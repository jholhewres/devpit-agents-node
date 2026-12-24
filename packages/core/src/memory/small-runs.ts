import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { MemorySummarized, NodeToCloud } from "@devpit/protocol";
import { loginRefused } from "../claude/login-refused.ts";
import { claudeMissing } from "../claude/missing.ts";
import { nanobotArgs } from "../claude/nanobot.ts";
import { lines, parseStreamLine, type StreamResult } from "../claude/stream.ts";
import type { Clock } from "../clock.ts";
import { writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { DevpitNode } from "../node.ts";
import type { Supervisor, Work } from "../supervisor.ts";
import { childEnv } from "../turns.ts";

/** How long a run may take. */
const RUN_MS = 3 * 60_000;
/** How long an end is kept to be told again: as long as the cloud waits before it asks again. */
const KEPT_MS = 15 * 60_000;
const MAX_KEPT = 50;
const MAX_WAITING = 10;

export type SmallRunsOptions = {
  node: DevpitNode;
  supervisor: Supervisor;
  clock: Clock;
  /** Where each run keeps its files while it runs: the node's alone. */
  runDir: string;
  claudeBin: () => string | undefined;
  env?: Record<string, string | undefined>;
  logger?: Logger;
  timeoutMs?: number;
};

/** What a run came to: the model's text, or why there is none. */
export type Ended = Pick<MemorySummarized, "error" | "usage"> & { text?: string };
const fails = (code: string, message: string): Ended => ({ error: { code, message } });

/**
 * Work the cloud gives a small model on this computer: a process of its own, as a NanoBot
 * runs, with no tool, no MCP server and an empty folder, given only text. Nothing of what
 * was said is logged or kept.
 */
export abstract class SmallRuns<Order extends { model: string }> {
  /** Each with its processes, once it has a place. */
  private readonly running = new Map<string, Work | undefined>();
  private readonly starts = new Set<Promise<void>>();
  private readonly ended = new Map<string, { at: number; message: NodeToCloud }>();
  private readonly log: Logger;
  private closed = false;

  /** What it is called in the log and among this computer's work. */
  protected abstract readonly kind: string;
  protected abstract idOf(order: Order): string;
  protected abstract prompt(order: Order): string;
  protected abstract input(order: Order): string;
  protected abstract answer(order: Order, ended: Ended, durationMs: number): NodeToCloud;

  constructor(private readonly options: SmallRunsOptions) {
    this.log = options.logger ?? silentLogger;
  }

  protected take(order: Order): Promise<void> {
    const run = this.start(order).finally(() => this.starts.delete(run));
    this.starts.add(run);
    return run;
  }

  private async start(order: Order): Promise<void> {
    const id = this.idOf(order);
    const before = this.ended.get(id);
    if (before) {
      this.options.node.send(before.message);
      return;
    }
    if (this.closed || this.running.has(id)) return;
    const started = Date.now();
    if (this.running.size >= MAX_WAITING)
      return this.done(order, started, fails("limit", "As many run as may: later."));
    this.running.set(id, undefined);
    try {
      const work = await this.options.supervisor.place({
        kind: "extraction",
        id: `${this.kind} ${id}`,
        agentId: id,
        priority: "background",
        size: JSON.stringify(order).length,
        onWait: () => {},
      });
      if (this.closed) return await work?.close();
      if (!work) return this.done(order, started, fails("limit", "The node has no room now."));
      this.running.set(id, work);
      let ended: Ended;
      try {
        ended = await this.run(order, work);
      } catch (error) {
        this.log.error("a small model's run failed", {
          kind: this.kind,
          id,
          error: (error as Error).message,
        });
        ended = fails("node_error", "The node could not run it.");
      } finally {
        await work.close();
      }
      if (!this.closed) this.done(order, started, ended);
    } finally {
      this.running.delete(id);
    }
  }

  private async run(order: Order, work: Work): Promise<Ended> {
    const bin = this.options.claudeBin();
    if (!bin) return fails("cli_missing", claudeMissing());
    await mkdir(this.options.runDir, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(this.options.runDir, `${this.kind}-`));
    const timer = this.options.clock.after(this.options.timeoutMs ?? RUN_MS, () => {
      work.stop().catch(() => {});
    });
    try {
      const folder = join(dir, "empty");
      await mkdir(folder, { mode: 0o500 });
      const mcpPath = join(dir, "mcp.json");
      const promptPath = join(dir, "prompt");
      await writePrivateFile(mcpPath, JSON.stringify({ mcpServers: {} }));
      await writePrivateFile(promptPath, this.prompt(order));
      const cmd = nanobotArgs({ bin, model: order.model, mcpPath, promptPath });
      const env = { ...childEnv(this.options.env), CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" };
      const proc = await work.spawn(cmd, { cwd: folder, env });
      // Stopped as it started: the stop did not see it, and it is given nothing.
      if (this.closed) return fails("stopped", "The node stopped.");
      const content = [{ type: "text", text: this.input(order) }];
      proc.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
      await Promise.resolve(proc.stdin.end()).catch(() => {});
      // Read so the CLI never waits on it; it may quote what was said, so it is not kept.
      proc.stderr.pipeTo(new WritableStream()).catch(() => {});
      const drained = new AbortController();
      proc.exited.then(() => setTimeout(() => drained.abort(), 500));
      let result: StreamResult | undefined;
      let bare = false;
      for await (const line of lines(proc.stdout, drained.signal)) {
        for (const item of parseStreamLine(line)) {
          // Nothing but the model: a CLI that started with a tool, or called one, is not believed.
          if (item.kind === "setup")
            bare = item.permissionMode === "dontAsk" && (item.tools ?? ["?"]).length === 0;
          if (item.kind === "mcp" && item.servers.length) bare = false;
          if (item.kind === "event" && item.event.kind === "tool_use") bare = false;
          if (item.kind === "result") result = item.result;
        }
      }
      await proc.exited;
      const usage = result?.usage;
      const text = result?.ok && bare ? (result.result ?? "").trim() : "";
      if (!text) {
        if (result?.ok && !bare) this.log.error("the CLI gave a small model more than its job");
        const refused = result?.noLogin && !this.closed ? await loginRefused(bin, env) : undefined;
        return {
          ...fails(
            refused?.code ?? "cli_error",
            refused?.message ?? "Claude Code could not do it.",
          ),
          ...(usage ? { usage } : {}),
        };
      }
      return { text, ...(usage ? { usage } : {}) };
    } finally {
      timer.cancel();
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private done(order: Order, started: number, ended: Ended): void {
    const id = this.idOf(order);
    const message = this.answer(order, ended, Math.max(0, Date.now() - started));
    this.log.info("a small model's run ended", {
      kind: this.kind,
      id,
      ...(ended.error ? { code: ended.error.code } : {}),
    });
    // `limit` is no end: the cloud asks again, and is answered then.
    if (ended.error?.code !== "limit") {
      const now = Date.now();
      for (const [one, kept] of this.ended)
        if (now - kept.at > KEPT_MS || this.ended.size >= MAX_KEPT) this.ended.delete(one);
      this.ended.set(id, { at: now, message });
    }
    this.options.node.send(message);
  }

  close(): void {
    this.closed = true;
  }

  /** Ends every run, those that wait too; their processes are gone when this settles. */
  async stopAll(): Promise<void> {
    this.close();
    for (const id of this.running.keys())
      this.options.supervisor.leave("extraction", `${this.kind} ${id}`);
    await Promise.all([...this.running.values()].map((work) => work?.stop()));
    await Promise.allSettled(this.starts);
  }
}
