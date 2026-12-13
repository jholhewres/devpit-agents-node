import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  NANOBOT_LIMITS,
  type NanobotDone,
  type NanobotOutcome,
  type NanobotStart,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import {
  nanobotAgain,
  nanobotArgs,
  nanobotInput,
  nanobotPrompt,
  readOutcome,
} from "./claude/nanobot.ts";
import { lines, parseStreamLine, type StreamResult } from "./claude/stream.ts";
import type { Clock } from "./clock.ts";
import { writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";
import { DISK_FULL } from "./resources.ts";
import { CLI_SEARCH, RUN_SERVER, RunRefused, type RunTools, ToolRun } from "./run-tools.ts";
import type { Supervisor, Work } from "./supervisor.ts";
import { childEnv } from "./turns.ts";
import { Given, textsIn } from "./web/links.ts";

const MAX_WAITING = 20;
const RUN_MS = 10 * 60_000;
/** Before its time is up a run with tools is told to answer: this long, or a third of it. */
const ANSWER_MS = 60_000;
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
  /** The tools an order may bring; without it, such an order is refused. */
  tools?: RunTools;
  env?: Record<string, string | undefined>;
  logger?: Logger;
  /** How long a run may take (tests). */
  timeoutMs?: number;
};

type Ended = Pick<NanobotDone, "status" | "outcome" | "error" | "usage" | "reached" | "calls">;
/** Why the node stopped a run that the cloud still wanted. */
type Stopped = "timeout" | "not_isolated" | "no_web" | "no_tools" | "no_answer";
type Run = {
  key: string;
  order: NanobotStart;
  /** Its place among what the node runs; none while it waits for one. */
  work?: Work;
  /** Why it was stopped, when it was. */
  stopped?: "cancelled" | Stopped;
  /** What it may call, when its order brings tools. */
  tools?: ToolRun;
  /** The addresses it was given: only these may be in its outcome. */
  given?: Given;
};

/** The same order sent again is the same work; with one more answer it goes further. */
const keyOf = (order: NanobotStart) => `${order.runId} ${order.answers.length}`;

/** The addresses an order gives its run: in its instruction, its items and its answers. */
function givenBy(order: NanobotStart): Given {
  const given = new Given();
  for (const text of [order.instruction, ...textsIn(order.items), ...textsIn(order.answers)])
    given.addIn(text);
  return given;
}

/**
 * NanoBots' runs: the cloud collected the items, and a CLI process that has
 * them and its job, and nothing else, reasons over them. It has no tool but those
 * its order brings, no MCP server or setting of the operator's, no memory and an
 * empty folder. Nothing of the items, or of what came of them, is logged or kept
 * on disk.
 *
 * A run belongs to no connection: one that drops changes nothing, and the cloud
 * asks for it again on the next.
 */
export class Nanobots {
  /** Those that run and those that wait to. */
  private readonly runs = new Map<string, Run>();
  private readonly ended = new Map<string, { at: number; message: NanobotDone }>();
  private readonly log: Logger;
  private closed = false;
  /** The CLI here showed that it has no web search the node can hold to a limit. */
  private searchless = false;

  constructor(private readonly options: NanobotsOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.on("nanobot.start", (order) => this.start(order));
    options.node.on("nanobot.cancel", (m) => this.cancel(m.runId));
  }

  /** Whether runs may search the web, as far as is known. */
  get searchesWeb(): boolean {
    return !this.searchless && this.options.node.detection.searchesWeb === true;
  }

  private async start(order: NanobotStart): Promise<void> {
    const key = keyOf(order);
    const before = this.ended.get(key);
    if (before) {
      this.options.node.send(before.message);
      return;
    }
    if (this.closed || this.runs.has(key)) return;
    const asked = Date.now();
    const { web, services } = order.tools ?? {};
    // A page may carry instructions: what reads it has nothing to give away.
    if (web && (services || order.items.length || order.answers.length))
      return this.done(
        order,
        asked,
        fails("web_with_private", "A run that searches the web is given nothing private."),
      );
    const full: Ended = fails("limit", "As many NanoBots wait on this node as may.");
    if ([...this.runs.values()].filter((run) => !run.work).length >= MAX_WAITING)
      return this.done(order, asked, full);
    const run: Run = { key, order };
    this.runs.set(key, run);
    const work = await this.options.supervisor.place({
      kind: "extraction",
      id: key,
      agentId: order.nanobot.id,
      priority: "background",
      size: JSON.stringify(order).length,
      // The cloud hears how it ends: that it waits changes nothing for it.
      onWait: () => {},
    });
    if (work && !run.stopped) {
      run.work = work;
      return this.run(run, work);
    }
    await work?.close();
    this.runs.delete(key);
    const refused = this.options.supervisor.diskFull
      ? fails(DISK_FULL.code, DISK_FULL.message)
      : full;
    if (!this.closed) this.done(order, asked, run.stopped ? { status: "cancelled" } : refused);
  }

  private async run(run: Run, work: Work): Promise<void> {
    const started = Date.now();
    const { order, key } = run;
    this.log.info("nanobot started", { runId: order.runId, nanobotId: order.nanobot.id });
    const { web = false, services } = order.tools ?? {};
    const limits = { ...NANOBOT_LIMITS, ...order.limits };
    run.given = givenBy(order);
    if (web || services)
      run.tools = new ToolRun({
        web,
        job: order.instruction,
        given: run.given,
        limits,
        onStuck: () => this.stop(run, "no_answer"),
        onRefused: (why, fields) =>
          this.log.warn("refused a nanobot's call", { runId: order.runId, why, ...fields }),
      });
    const { clock, timeoutMs = run.tools ? limits.seconds * 1000 : RUN_MS } = this.options;
    const tooLong = clock.after(timeoutMs, () => this.stop(run, "timeout"));
    const answerNow = clock.after(timeoutMs - Math.min(ANSWER_MS, timeoutMs / 3), () =>
      run.tools?.over("seconds"),
    );
    let dir: string | undefined;
    let ended: Ended;
    try {
      await mkdir(this.options.runDir, { recursive: true, mode: 0o700 });
      dir = await mkdtemp(join(this.options.runDir, "run-"));
      ended = await this.reason(run, work, dir);
    } catch (error) {
      if (error instanceof RunRefused) ended = fails(error.code, error.message);
      else {
        this.log.error("nanobot failed", { runId: order.runId, error: (error as Error).message });
        ended = fails("node_error", "The node could not run the NanoBot.");
      }
      if (run.stopped) ended = stoppedAs(run.stopped);
    }
    tooLong.cancel();
    answerNow.cancel();
    if (run.tools) {
      const { reached, calls } = run.tools;
      if (run.stopped === "timeout") reached.add("seconds");
      ended = { ...ended, calls, ...(reached.size ? { reached: [...reached] } : {}) };
      run.tools.close();
    }
    // Neither its CLI nor anything that one started runs on.
    await work.close();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    this.runs.delete(key);
    // The node is closing: the cloud hands the run out again, here or elsewhere.
    if (!this.closed) this.done(order, started, ended);
  }

  /** Asks for the outcome, and once more when it could not be used. */
  private async reason(run: Run, work: Work, dir: string): Promise<Ended> {
    const { order } = run;
    const bin = this.options.claudeBin();
    if (!bin) return fails("cli_missing", "Claude Code is not installed on this node.");
    const { tools } = run;
    if (tools) {
      if (!this.options.tools)
        throw new RunRefused("no_tools", "This node gives a NanoBot no tools.");
      await this.options.tools.open(tools, order);
    }
    const folder = join(dir, "empty");
    await mkdir(folder, { mode: 0o500 });
    const mcpPath = join(dir, "mcp.json");
    const promptPath = join(dir, "prompt");
    const settingsPath = join(dir, "settings.json");
    const given = tools && this.options.tools ? cliFiles(tools, this.options.tools) : undefined;
    await writePrivateFile(mcpPath, JSON.stringify({ mcpServers: given?.servers ?? {} }));
    if (given) await writePrivateFile(settingsPath, JSON.stringify(given.settings));
    const told = tools && {
      names: tools.names,
      web: tools.web,
      calls: order.limits?.calls ?? NANOBOT_LIMITS.calls,
      today: new Date(this.options.clock.now()).toLocaleDateString("sv"),
    };
    await writePrivateFile(promptPath, nanobotPrompt(order, told));
    const cmd = nanobotArgs({
      bin,
      model: order.model,
      mcpPath,
      promptPath,
      ...(tools ? { tools: { names: tools.names, settingsPath } } : {}),
    });
    let taken = 0;
    const reading = {
      link: (address: string) => (tools ? tools.link(address) : run.given?.get(address)),
      web: tools?.web ?? false,
      taken: () => taken++,
    };
    let usage: StreamResult["usage"];
    let outcome: NanobotOutcome | undefined;
    let wrong: string | undefined;
    let attempt = 0;
    /** Takes what the CLI answered; what to say to it when that could not be used. */
    const judge = (result: StreamResult): string | undefined => {
      taken = 0;
      const read = readOutcome(result.result ?? "", order.fields, reading);
      if ("outcome" in read) {
        outcome = read.outcome;
        // How many, never which: they are what the model wrote.
        if (taken)
          this.log.info("took addresses out of a nanobot's answer", {
            runId: order.runId,
            count: taken,
          });
        return undefined;
      }
      wrong = read.wrong;
      this.log.warn("a nanobot's answer could not be used", { runId: order.runId, attempt, wrong });
      // What it found is in its conversation, which goes on; without tools it starts over.
      return tools && attempt++ === 0 ? nanobotAgain(wrong) : undefined;
    };
    for (; attempt < 2 && !outcome && !run.stopped; attempt++) {
      const text = tools?.web ? "Do the job now." : nanobotInput(order, wrong);
      const result = await this.ask(run, work, cmd, folder, text, judge);
      if (result?.usage) usage = plus(usage, result.usage);
      // What the CLI says of it may quote what it was given.
      if (!run.stopped && !result?.ok)
        return { ...fails("cli_error", "Claude Code could not answer."), usage };
      if (tools) break;
    }
    if (run.stopped) return { ...stoppedAs(run.stopped), usage };
    if (outcome) return { status: "ok", outcome, usage };
    return { ...fails("bad_outcome", `The NanoBot's answer could not be used: ${wrong}.`), usage };
  }

  /**
   * One run of the CLI: how it ended, if it did. Each good answer goes to
   * `judge`, and what that returns is said to it in the same conversation.
   */
  private async ask(
    run: Run,
    work: Work,
    cmd: string[],
    cwd: string,
    text: string,
    judge: (result: StreamResult) => string | undefined,
  ): Promise<StreamResult | undefined> {
    const proc = await work.spawn(cmd, {
      cwd,
      // No file is attached to what it reads, whatever an item names.
      env: { ...childEnv(this.options.env), CLAUDE_CODE_DISABLE_ATTACHMENTS: "1" },
    });
    const say = (text: string) => {
      const content = [{ type: "text", text }];
      proc.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    };
    const hangUp = () => Promise.resolve(proc.stdin.end()).catch(() => {});
    // Stopped while it started: nothing had its processes to end yet.
    if (run.stopped) await work.stop();
    else say(text);
    const { tools } = run;
    // With tools it may be told once more, in the conversation that holds what it found.
    if (run.stopped || !tools) await hangUp();
    else await Promise.resolve(proc.stdin.flush()).catch(() => {});
    // Read so the CLI never waits on it; it may quote the items, so it is not kept.
    proc.stderr.pipeTo(new WritableStream()).catch(() => {});
    const drained = new AbortController();
    proc.exited.then(() => setTimeout(() => drained.abort(), 500));
    const names = tools?.names ?? [];
    const servers = tools ? [RUN_SERVER] : [];
    /** What the CLI said it started with: the tools and the server it was given, each said. */
    let bare = false;
    let serverless = false;
    /** Calls of what it was not given: the CLI refuses them, or it is stopped. */
    const outside = new Set<string>();
    const searches = new Set<string>();
    const found = new Map<string, string[]>();
    let result: StreamResult | undefined;
    const more = (said: string) => {
      if (run.stopped) return;
      this.log.error("the CLI gave a nanobot more than its job", {
        runId: run.order.runId,
        said,
        bare,
        serverless,
      });
      this.stop(run, "not_isolated");
    };
    for await (const line of lines(proc.stdout, drained.signal)) {
      for (const item of parseStreamLine(line)) {
        if (item.kind === "setup") {
          bare =
            item.permissionMode === "dontAsk" &&
            item.tools?.every((name) => names.includes(name)) === true;
          if (!bare) more(item.kind);
          else if (!names.every((name) => item.tools?.includes(name)))
            this.without(run, item.tools ?? []);
        }
        if (item.kind === "mcp") {
          serverless = item.servers.every(({ name }) => servers.includes(name));
          if (!serverless) more(item.kind);
        }
        if (item.kind === "spent") tools?.spend(item.id, item.tokens);
        if (item.kind === "event" && item.event.kind === "tool_use") {
          const { name, toolUseId } = item.event;
          if (!tools) more(item.event.kind);
          else if (name === CLI_SEARCH && tools.web) searches.add(toolUseId);
          else if (!names.includes(name)) outside.add(toolUseId);
          else tools.calling(name, item.event.input);
        }
        if (item.kind === "found" && searches.has(item.toolUseId))
          found.set(item.toolUseId, item.urls);
        if (item.kind === "event" && item.event.kind === "tool_result") {
          const { toolUseId, isError } = item.event;
          if (outside.has(toolUseId) && !isError) more(item.event.kind);
          // A CLI that does not ask the node before it searches keeps to no limit.
          const asked = searches.delete(toolUseId);
          if (asked && !tools?.searched(toolUseId, !isError, found.get(toolUseId)))
            this.without(run, []);
        }
        if (item.kind === "result") {
          // An answer from a CLI that never said what it started with.
          if (item.result.ok && !(bare && serverless)) more(item.kind);
          const again = item.result.ok && !run.stopped ? judge(item.result) : undefined;
          result = { ...item.result, usage: sum(result, item.result, tools !== undefined) };
          if (again) say(again);
          else if (tools) await hangUp();
        }
      }
    }
    await proc.exited;
    return result;
  }

  /** Ends a run whose CLI does not have the tools it was to have. */
  private without(run: Run, has: string[]): void {
    const searchless = run.tools?.web === true && !has.includes(CLI_SEARCH);
    this.log.warn("the CLI did not start with a nanobot's tools", {
      runId: run.order.runId,
      searchless,
    });
    // The next hello no longer says that runs here may search.
    if (searchless) this.searchless = true;
    this.stop(run, searchless ? "no_web" : "no_tools");
  }

  private cancel(runId: string): void {
    for (const run of this.runs.values())
      if (run.order.runId === runId) this.stop(run, "cancelled");
  }

  private stop(run: Run, why: NonNullable<Run["stopped"]>): void {
    run.stopped ??= why;
    run.tools?.close();
    this.options.supervisor.leave("extraction", run.key);
    run.work?.stop().catch((error: Error) => {
      this.log.warn("could not end a nanobot's processes", { error: error.message });
    });
  }

  private done(order: NanobotStart, started: number, ended: Ended): void {
    const { runId } = order;
    const { usage, error, outcome, status, reached, calls } = ended;
    const message: NanobotDone = {
      v: PROTOCOL_MAJOR,
      type: "nanobot.done",
      runId,
      status,
      ...(outcome ? { outcome } : {}),
      ...(error ? { error } : {}),
      ...(usage ? { usage } : {}),
      ...(reached ? { reached } : {}),
      ...(calls ? { calls } : {}),
      durationMs: Math.max(0, Date.now() - started),
    };
    this.log.info("nanobot ended", {
      runId,
      status,
      durationMs: message.durationMs,
      ...(outcome ? { outcome: outcome.kind } : {}),
      ...(reached ? { reached: reached.join(",") } : {}),
      ...(calls ? { calls: calls.reduce((n, { ok, failed }) => n + ok + failed, 0) } : {}),
      ...(error ? { error: error.code } : {}),
    });
    // With no room, or not wanted any more, the same order later is new work.
    if (error?.code !== "limit" && error?.code !== DISK_FULL.code && status !== "cancelled")
      this.keep(keyOf(order), message);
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
    const all = [...this.runs.values()];
    for (const run of all) this.stop(run, "cancelled");
    await Promise.all(all.map((run) => run.work?.stop()));
  }
}

const fails = (code: string, message: string): Ended => ({
  status: "error",
  error: { code, message },
});

const STOPPED: Record<Stopped, string> = {
  timeout: "The NanoBot took too long and was stopped.",
  not_isolated: "The CLI started with more than its job, so the node stopped it.",
  no_web: "Claude Code on this computer cannot search the web.",
  no_tools: "Claude Code on this computer did not take the run's tools.",
  no_answer: "The NanoBot came to its limit and did not answer.",
};
const stoppedAs = (why: "cancelled" | Stopped): Ended =>
  why === "cancelled" ? { status: "cancelled" } : fails(why, STOPPED[why]);

/** What the CLI is given so that it reaches the run's tools, and asks before it searches. */
function cliFiles(run: ToolRun, tools: RunTools) {
  const urls = tools.urls();
  const headers = { Authorization: `Bearer ${run.token}` };
  const hook = { type: "http", url: urls.search, headers, timeout: 10 };
  return {
    servers: { [RUN_SERVER]: { type: "http", url: urls.mcp, headers } },
    settings: run.web ? { hooks: { PreToolUse: [{ matcher: CLI_SEARCH, hooks: [hook] }] } } : {},
  };
}

type Usage = NonNullable<StreamResult["usage"]>;
/**
 * What one CLI process used up to its newest answer: each tells the tokens of
 * its own, and the cost of all. `cached` counts what it read into its cache too.
 */
function sum(
  before: StreamResult | undefined,
  now: StreamResult,
  cached: boolean,
): Usage | undefined {
  if (!now.usage) return before?.usage;
  const { inputTokens, outputTokens, costUsd } = now.usage;
  return {
    inputTokens:
      (before?.usage?.inputTokens ?? 0) + inputTokens + (cached ? (now.cachedTokens ?? 0) : 0),
    outputTokens: (before?.usage?.outputTokens ?? 0) + outputTokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}
function plus(a: Usage | undefined, b: Usage): Usage {
  if (!a) return b;
  const cost = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(a.costUsd !== undefined || b.costUsd !== undefined ? { costUsd: cost } : {}),
  };
}
