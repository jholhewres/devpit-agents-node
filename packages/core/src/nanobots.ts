import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type NanobotDone, type NanobotStart, PROTOCOL_MAJOR } from "@devpit/protocol";
import { nanobotArgs, nanobotInput, nanobotPrompt, readOutcome } from "./claude/nanobot.ts";
import { lines, parseStreamLine, type StreamResult } from "./claude/stream.ts";
import type { Clock } from "./clock.ts";
import { writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";
import type { Supervisor, Work } from "./supervisor.ts";
import { childEnv } from "./turns.ts";

/** How many run at once. A fixed few until the node's queue decides (docs/runtime.md). */
export const NANOBOTS_AT_ONCE = 2;
const MAX_WAITING = 20;
const RUN_MS = 10 * 60_000;
/** How long an end is kept to be told again: as long as the cloud waits for one. */
const KEPT_MS = 75 * 60_000;
const MAX_KEPT = 50;

export type NanobotsOptions = {
  node: DevpitNode;
  supervisor: Supervisor;
  clock: Clock;
  /** Where each run keeps its files while it runs: the node's alone. */
  runDir: string;
  claudeBin: () => string | undefined;
  env?: Record<string, string | undefined>;
  logger?: Logger;
  /** How long a run may take (tests). */
  timeoutMs?: number;
};

type Ended = Pick<NanobotDone, "status" | "outcome" | "error" | "usage">;
type Run = {
  key: string;
  order: NanobotStart;
  work?: Work;
  /** Why it was stopped, when it was. */
  stopped?: "cancelled" | "timeout" | "not_isolated";
};

/** The same order sent again is the same work; with one more answer it goes further. */
const keyOf = (order: NanobotStart) => `${order.runId} ${order.answers.length}`;

/**
 * NanoBots' runs: the cloud collected the items, and a CLI process that has
 * them and its job, and nothing else, reasons over them. It has no tool, no MCP,
 * no setting of the operator's, no memory and an empty folder. Nothing of the
 * items, or of what came of them, is logged or kept on disk.
 *
 * A run belongs to no connection: one that drops changes nothing, and the cloud
 * asks for it again on the next.
 */
export class Nanobots {
  private readonly running = new Map<string, Run>();
  private waiting: Run[] = [];
  private readonly ended = new Map<string, { at: number; message: NanobotDone }>();
  private readonly log: Logger;
  private closed = false;

  constructor(private readonly options: NanobotsOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.on("nanobot.start", (order) => this.start(order));
    options.node.on("nanobot.cancel", (m) => this.cancel(m.runId));
    options.supervisor.onFree(() => this.next());
  }

  private start(order: NanobotStart): void {
    const key = keyOf(order);
    const before = this.ended.get(key);
    if (before) {
      this.options.node.send(before.message);
      return;
    }
    if (this.running.has(key) || this.waiting.some((run) => run.key === key)) return;
    if (this.waiting.length >= MAX_WAITING) {
      this.done(order, Date.now(), {
        status: "error",
        error: { code: "limit", message: "As many NanoBots wait on this node as may." },
      });
      return;
    }
    this.waiting.push({ key, order });
    this.next();
  }

  /** Starts the ones there is room for, unless the node has all the agents' turns it may: those go first. */
  private next(): void {
    const { supervisor } = this.options;
    while (!this.closed && this.waiting.length && !supervisor.full("turn")) {
      const { runId, nanobot } = (this.waiting[0] as Run).order;
      const work = supervisor.open("extraction", runId, nanobot.id);
      if (!work) return;
      const run = this.waiting.shift() as Run;
      run.work = work;
      this.running.set(run.key, run);
      void this.run(run, work);
    }
  }

  private async run(run: Run, work: Work): Promise<void> {
    const started = Date.now();
    const { order, key } = run;
    this.log.info("nanobot started", { runId: order.runId, nanobotId: order.nanobot.id });
    const tooLong = this.options.clock.after(this.options.timeoutMs ?? RUN_MS, () =>
      this.stop(run, "timeout"),
    );
    let dir: string | undefined;
    let ended: Ended;
    try {
      await mkdir(this.options.runDir, { recursive: true, mode: 0o700 });
      dir = await mkdtemp(join(this.options.runDir, "run-"));
      ended = await this.reason(run, work, dir);
    } catch (error) {
      this.log.error("nanobot failed", { runId: order.runId, error: (error as Error).message });
      ended = fails("node_error", "The node could not run the NanoBot.");
    }
    tooLong.cancel();
    // Neither its CLI nor anything that one started runs on.
    await work.close();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    this.running.delete(key);
    // The node is closing: the cloud hands the run out again, here or elsewhere.
    if (!this.closed) this.done(order, started, ended);
    this.next();
  }

  /** Asks for the outcome, and once more when it could not be used. */
  private async reason(run: Run, work: Work, dir: string): Promise<Ended> {
    const { order } = run;
    const bin = this.options.claudeBin();
    if (!bin) return fails("cli_missing", "Claude Code is not installed on this node.");
    const folder = join(dir, "empty");
    await mkdir(folder, { mode: 0o500 });
    const mcpPath = join(dir, "mcp.json");
    const promptPath = join(dir, "prompt");
    await writePrivateFile(mcpPath, JSON.stringify({ mcpServers: {} }));
    await writePrivateFile(promptPath, nanobotPrompt(order));
    const cmd = nanobotArgs({ bin, model: order.model, mcpPath, promptPath });
    let usage: StreamResult["usage"];
    let wrong: string | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (run.stopped) break;
      const result = await this.ask(run, work, cmd, folder, nanobotInput(order, wrong));
      if (result?.usage) usage = plus(usage, result.usage);
      if (run.stopped) break;
      if (!result?.ok) {
        // What the CLI says of it may quote what it was given.
        return { ...fails("cli_error", "Claude Code could not answer."), usage };
      }
      const read = readOutcome(result.result ?? "", order.fields);
      if ("outcome" in read) return { status: "ok", outcome: read.outcome, usage };
      wrong = read.wrong;
      this.log.warn("a nanobot's answer could not be used", { runId: order.runId, attempt, wrong });
    }
    if (run.stopped === "cancelled") return { status: "cancelled", usage };
    if (run.stopped === "timeout")
      return { ...fails("timeout", "The NanoBot took too long and was stopped."), usage };
    if (run.stopped === "not_isolated")
      return {
        ...fails("not_isolated", "The CLI started with more than its job, so the node stopped it."),
        usage,
      };
    return { ...fails("bad_outcome", `The NanoBot's answer could not be used: ${wrong}.`), usage };
  }

  /** One run of the CLI: what it answered, if it did. */
  private async ask(
    run: Run,
    work: Work,
    cmd: string[],
    cwd: string,
    text: string,
  ): Promise<StreamResult | undefined> {
    const proc = await work.spawn(cmd, {
      cwd,
      // No file is attached to what it reads, whatever an item names.
      env: { ...childEnv(this.options.env), CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" },
    });
    // Stopped while it started: nothing had its processes to end yet.
    if (run.stopped) await work.stop();
    else {
      const content = [{ type: "text", text }];
      proc.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    }
    await Promise.resolve(proc.stdin.end()).catch(() => {});
    // Read so the CLI never waits on it; it may quote the items, so it is not kept.
    proc.stderr.pipeTo(new WritableStream()).catch(() => {});
    const drained = new AbortController();
    proc.exited.then(() => setTimeout(() => drained.abort(), 500));
    /** What the CLI said it started with: no tool and no server, each said. */
    let bare = false;
    let serverless = false;
    let result: StreamResult | undefined;
    for await (const line of lines(proc.stdout, drained.signal)) {
      for (const item of parseStreamLine(line)) {
        if (item.kind === "setup")
          bare = item.tools?.length === 0 && item.permissionMode === "dontAsk";
        if (item.kind === "mcp") serverless = item.servers.length === 0;
        const more =
          (item.kind === "setup" && !bare) ||
          (item.kind === "mcp" && !serverless) ||
          (item.kind === "event" && item.event.kind === "tool_use") ||
          // An answer from a CLI that never said what it started with.
          (item.kind === "result" && item.result.ok && !(bare && serverless));
        if (more && !run.stopped) {
          this.log.error("the CLI gave a nanobot more than its job", {
            runId: run.order.runId,
            said: item.kind,
            bare,
            serverless,
          });
          this.stop(run, "not_isolated");
        }
        if (item.kind === "result") result = item.result;
      }
    }
    await proc.exited;
    return result;
  }

  private cancel(runId: string): void {
    const waiting = this.waiting.filter((run) => run.order.runId === runId);
    this.waiting = this.waiting.filter((run) => run.order.runId !== runId);
    for (const { order } of waiting) this.done(order, Date.now(), { status: "cancelled" });
    for (const run of this.running.values())
      if (run.order.runId === runId) this.stop(run, "cancelled");
  }

  private stop(run: Run, why: NonNullable<Run["stopped"]>): void {
    run.stopped ??= why;
    run.work?.stop().catch((error: Error) => {
      this.log.warn("could not end a nanobot's processes", { error: error.message });
    });
  }

  private done(order: NanobotStart, started: number, ended: Ended): void {
    const { runId } = order;
    const { usage, error, outcome, status } = ended;
    const message: NanobotDone = {
      v: PROTOCOL_MAJOR,
      type: "nanobot.done",
      runId,
      status,
      ...(outcome ? { outcome } : {}),
      ...(error ? { error } : {}),
      ...(usage ? { usage } : {}),
      durationMs: Math.max(0, Date.now() - started),
    };
    this.log.info("nanobot ended", {
      runId,
      status,
      durationMs: message.durationMs,
      ...(outcome ? { outcome: outcome.kind } : {}),
      ...(error ? { error: error.code } : {}),
    });
    // With no room, or not wanted any more, the same order later is new work.
    if (error?.code !== "limit" && status !== "cancelled") this.keep(keyOf(order), message);
    this.options.node.send(message);
  }

  /** Kept in memory alone, in case the connection it went out on was already gone. */
  private keep(key: string, message: NanobotDone): void {
    const now = Date.now();
    this.ended.set(key, { at: now, message });
    for (const [old, { at }] of this.ended)
      if (this.ended.size > MAX_KEPT || now - at > KEPT_MS) this.ended.delete(old);
  }

  /** Ends every run and takes no other; their processes are gone when this settles. */
  async stopAll(): Promise<void> {
    this.closed = true;
    this.waiting = [];
    const all = [...this.running.values()];
    for (const run of all) this.stop(run, "cancelled");
    await Promise.all(all.map((run) => run.work?.stop()));
  }
}

const fails = (code: string, message: string): Ended => ({
  status: "error",
  error: { code, message },
});

type Usage = NonNullable<StreamResult["usage"]>;
function plus(a: Usage | undefined, b: Usage): Usage {
  if (!a) return b;
  const cost = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(a.costUsd !== undefined || b.costUsd !== undefined ? { costUsd: cost } : {}),
  };
}
