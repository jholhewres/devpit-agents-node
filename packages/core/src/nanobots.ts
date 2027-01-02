import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_PROFILE,
  DEVPIT_MCP_NAME,
  missionOrderText,
  missionToolClass,
  missionToolParts,
  missionToolsBy,
  NANOBOT_LIMITS,
  NANOBOT_PARTIAL_CHARS,
  type NanobotAgent,
  type NanobotDone,
  type NanobotOutcome,
  type NanobotStart,
  nanobotAgent,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import type { AllowList } from "./allowlist.ts";
import { type Approvals, digestOf } from "./approvals.ts";
import { ClaudeEngine } from "./claude/engine.ts";
import type { ClaudeProfiles } from "./claude/profiles.ts";
import type { CliServers } from "./claude/servers.ts";
import { WITH_HOOKS } from "./claude/with-hooks.ts";
import { sizedError } from "./cli-output.ts";
import type { Clock } from "./clock.ts";
import {
  CliLoginMissing,
  CliMissing,
  type Engine,
  type EngineLaunch,
  type EngineLogin,
  ModelUnknown,
  ProfileUnavailable,
  type StreamResult,
} from "./engine.ts";
import { writePrivateFile } from "./files.ts";
import { HiddenValues } from "./hide-values.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { McpCommands } from "./mcp/commands.ts";
import { McpConfigError } from "./mcp/config.ts";
import { prepareMcp } from "./mcp/launch.ts";
import type { McpServer } from "./mcp/server.ts";
import { missionFiles } from "./mission-files.ts";
import type { NanobotOperations } from "./nanobot-operations.ts";
import {
  agentRunInput,
  agentRunPrompt,
  nanobotAgain,
  nanobotInput,
  nanobotPrompt,
  readOutcome,
} from "./nanobot-prompts.ts";
import type { DevpitNode } from "./node.ts";
import { RanTurns } from "./ran-turns.ts";
import { DISK_FULL } from "./resources.ts";
import { CLI_SEARCH, RUN_SERVER, RunRefused, type RunTools, ToolRun } from "./run-tools.ts";
import { projectRefInScope } from "./scope.ts";
import type { SecretStore } from "./secrets.ts";
import type { Supervisor, Work } from "./supervisor.ts";
import { Timing } from "./timing.ts";
import { type UsageLog, UsageTally } from "./usage-log.ts";
import { Given, plainText, textsIn } from "./web/links.ts";

const MAX_WAITING = 20;
const RUN_MS = 10 * 60_000;
/** Before its time is up a run with tools is told to answer: this long, or a third of it. */
const ANSWER_MS = 60_000;
/** How long an end is kept to be told again: as long as the cloud waits for one. */
const KEPT_MS = 75 * 60_000;
const MAX_KEPT = 50;
/** How long the node waits, as it stops, for its runs to write down what they used. */
const LAST_MS = 2000;

/** What a NanoBot's run as its agent needs of the node: what its agents' turns have. */
export type AgentRunDeps = {
  mcp: McpServer;
  secrets: SecretStore;
  accountId: string;
  nodeId: string;
  commands?: McpCommands;
  cliServers?: Pick<CliServers, "known"> & Partial<Pick<CliServers, "addresses">>;
  profiles?: Pick<ClaudeProfiles, "choose">;
};

export type NanobotsOptions = {
  /** Every value kept here, to hide them in what leaves, and those of services. */
  values?: () => Promise<string[]>;
  keys?: () => Promise<string[]>;
  node: DevpitNode;
  supervisor: Supervisor;
  clock: Clock;
  /** Where each run keeps its files while it runs: the node's alone. */
  runDir: string;
  claudeBin: () => string | undefined;
  /** The CLIs they may run with besides Claude Code at `claudeBin`. */
  engines?: Engine[];
  /** The tools an order may bring; without it, such an order is refused. */
  tools?: RunTools;
  /** Without it, a run as its agent is refused (`no_agent_runs`). */
  agents?: AgentRunDeps;
  /** The node's live allow-list for a mission's project documents. */
  allowList?: Pick<AllowList, "check">;
  /** Only the node's own registered executables, with a signed one-run approval. */
  operations?: NanobotOperations;
  /** Uses the operator's approval of a mission's tools; without it, none is good here. */
  approvals?: Pick<Approvals, "claimMissionTools">;
  /** The attempts that may have written, kept across starts; in memory alone without it. */
  attempts?: RanTurns;
  env?: Record<string, string | undefined>;
  logger?: Logger;
  /** Where the tokens of each run are written down. */
  usage?: UsageLog;
  /** How long a run may take (tests). */
  timeoutMs?: number;
};

const ALREADY_RAN = fails(
  "already_ran",
  "This attempt already ran on this computer and may have changed something, so it was not run again. Check what it did.",
);
const NOT_RECORDED = fails(
  "not_recorded",
  "The mission was not run: this computer could not keep a record that it was to run, so it might have run twice. Its disk may be full, or ran-attempts.json in the node's folder damaged.",
);
const NO_SERVER = "A mission tool has no matching server on this node.";

type Ended = Pick<
  NanobotDone,
  "status" | "outcome" | "error" | "usage" | "reached" | "calls" | "partial"
>;
/** Why the node stopped a run that the cloud still wanted. */
type Stopped = "timeout" | "tokens" | "not_isolated" | "no_web" | "no_tools" | "no_answer";
type Run = {
  key: string;
  order: NanobotStart;
  engine: Engine;
  timing: Timing;
  tally: UsageTally;
  /** Settles once nothing of it runs or waits any more. */
  over: PromiseWithResolvers<void>;
  /** Its place among what the node runs; none while it waits for one. */
  work?: Work;
  /** Why it was stopped, when it was. */
  stopped?: "cancelled" | Stopped;
  /** What it may call, when its order brings tools. */
  tools?: ToolRun;
  /** Revoke the agent's connection access without waiting for its CLI to exit. */
  agentToken?: string;
  /** The addresses it was given: only these may be in its outcome. */
  given?: Given;
  /** A run as its agent: the end of what it wrote, for its partial result. */
  wrote?: string;
  /** A run as its agent: what each message of the model's took. */
  spent?: Map<string, number>;
  /** Mission calls across the entire conversation, including a corrected answer. */
  missionCalls?: number;
  /** A mission's tools the operator approved for this run, by their whole names. */
  approved?: string[];
  /** What a mission called, by whole name: how often it went well and not. */
  called?: Map<string, NonNullable<NanobotDone["calls"]>[number]>;
};

/**
 * The same order sent again is the same work; with one more answer it goes further. One that
 * names its attempt is that attempt, whatever else of it changed on the way.
 */
const keyOf = (order: NanobotStart) => {
  if (order.attemptId) return `${order.runId} ${order.answers.length} attempt ${order.attemptId}`;
  return order.operation
    ? `${order.runId} operation ${digestOf(order.operation)}`
    : `${order.runId} ${order.answers.length}`;
};

/** A mission of a named attempt says what it called, also when that is nothing. */
const tellsCalls = (order: NanobotStart) => Boolean(order.attemptId && order.agent?.mission);

/**
 * What an attempt is kept by, when its mission may write: with a tool of its agent's own server,
 * or with one the operator approved, whatever new approval the same attempt comes back with.
 */
function writingAttempt({ runId, attemptId, agent }: NanobotStart) {
  if (!attemptId || !agent?.mission) return undefined;
  const writes = agent.mission.tools.some((tool) => missionToolClass(tool) !== "read");
  return writes ? digestOf({ runId, attemptId }) : undefined;
}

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
  private readonly ended = new Map<
    string,
    { at: number; message: NanobotDone; grantId?: string | undefined }
  >();
  private readonly log: Logger;
  private readonly engines: Engine[];
  private closed = false;
  private readonly attempts: RanTurns;
  /** Whether the record of attempts was read whole: until then none that may write runs. */
  private attemptsKnown = false;
  /** The CLI here showed that it has no web search the node can hold to a limit. */
  private searchless = false;

  constructor(private readonly options: NanobotsOptions) {
    this.log = options.logger ?? silentLogger;
    this.attempts = options.attempts ?? new RanTurns();
    this.engines = [
      new ClaudeEngine({
        bin: options.claudeBin,
        env: () => options.env,
        profiles: options.agents?.profiles,
        cliServers: options.agents?.cliServers,
      }),
      ...(options.engines ?? []),
    ];
    options.node.on("nanobot.start", (order) => this.start(order));
    options.node.on("nanobot.cancel", (m) => this.cancel(m.runId));
  }

  /** Whether a NanoBot may run as its agent here. */
  get runsAgents(): boolean {
    return this.options.agents !== undefined;
  }

  /** Whether a mission may use tools the operator approved by name. */
  get takesApprovedTools(): boolean {
    return this.runsAgents && this.options.approvals !== undefined;
  }

  /** Whether runs may search the web, as far as is known. */
  get searchesWeb(): boolean {
    return !this.searchless && this.options.node.detection.searchesWeb === true;
  }

  private start(order: NanobotStart): Promise<void> {
    return this.options.supervisor.answering(() => this.take(order));
  }

  private async take(order: NanobotStart): Promise<void> {
    const asked = Date.now();
    if (order.operation) {
      const { grant } = order.operation;
      if (
        !this.options.operations ||
        grant.nodeId !== this.options.agents?.nodeId ||
        grant.nanobotId !== order.nanobot.id ||
        grant.runId !== order.runId ||
        grant.seconds !== order.limits?.seconds ||
        order.agent ||
        order.tools ||
        order.fields.length ||
        order.items.length ||
        order.answers.length
      )
        return this.done(order, asked, fails("operation_invalid", "Invalid operation order."));
    }
    const key = keyOf(order);
    const before = this.ended.get(key);
    const grantId = order.agent?.missionTools?.grant.id;
    // With no attempt named, a new approval says that one that failed is tried again; one that
    // went well never is.
    const again =
      !order.attemptId &&
      !!grantId &&
      before?.grantId !== grantId &&
      before?.message.status === "error";
    if (before && !again) {
      this.options.node.send(before.message);
      return;
    }
    if (this.closed || this.runs.has(key)) return;
    const web = order.tools?.web;
    // A page may carry instructions: what reads it has nothing to give away.
    if (web && (order.items.length || order.answers.length))
      return this.done(
        order,
        asked,
        fails("web_with_private", "A run that searches the web is given nothing private."),
      );
    const { agent } = order;
    if (agent) {
      const refused = agentRefusal(agent, order, this.options.agents !== undefined);
      if (refused) return this.done(order, asked, refused);
    }
    const { cli = "claude" } = order;
    const engine = this.engines.find(({ id }) => id === cli);
    if (!engine)
      return this.done(
        order,
        asked,
        fails("cli_unsupported", `${cli} is not supported on this node yet.`),
      );
    if (!order.model && cli === "claude" && !order.operation)
      return this.done(order, asked, fails("no_model", "The order names no model."));
    if (web && !engine.capabilities.webSearch)
      return this.done(
        order,
        asked,
        fails("no_web", `${engine.name} cannot search the web on this node.`),
      );
    const full: Ended = fails("limit", "As many NanoBots wait on this node as may.");
    if ([...this.runs.values()].filter((run) => !run.work).length >= MAX_WAITING)
      return this.done(order, asked, full);
    const run: Run = {
      key,
      order,
      engine,
      timing: new Timing(),
      tally: new UsageTally(engine.id, order.model),
      over: Promise.withResolvers(),
    };
    if (order.agent || (!web && order.limits?.tokens)) run.spent = new Map();
    // Those that came before it, and no later one, so that no two wait for each other.
    const others = [...this.runs.values()].filter(
      (other) => other.order.runId === order.runId && (order.attemptId || other.order.attemptId),
    );
    this.runs.set(key, run);
    if (agent?.mission) {
      // On arrival: an approval does not run out while its run waits for a place.
      const refused = await this.ranBefore(order)
        .then((ran) => ran ?? this.admit(run, agent))
        .catch((error: Error) => {
          this.log.error("nanobot failed", { runId: order.runId, error: error.message });
          return fails("node_error", "The node could not run the NanoBot.");
        });
      if (refused || run.stopped) {
        this.over(run);
        if (!this.closed) this.done(order, asked, refused ?? { status: "cancelled" });
        return;
      }
    }
    const none: Pick<Ended, "calls"> = tellsCalls(order) ? { calls: [] } : {};
    if (others.length) {
      // Another attempt takes the place of the one before it, once nothing of that one runs.
      for (const other of others) this.stop(other, "cancelled");
      await Promise.all(others.map((other) => other.over.promise));
      if (run.stopped || this.closed) {
        this.over(run);
        if (!this.closed) this.done(order, asked, { status: "cancelled", ...none });
        return;
      }
    }
    const work = await this.options.supervisor.place({
      kind: "extraction",
      id: key,
      agentId: order.operation?.grant.agentId ?? order.nanobot.id,
      priority: "background",
      size: JSON.stringify(order).length,
      // The cloud hears how it ends: that it waits changes nothing for it.
      onWait: () => {},
    });
    if (work && !run.stopped) {
      run.work = work;
      run.timing.placed();
      return this.run(run, work).finally(() => this.over(run));
    }
    await work?.close();
    this.over(run);
    const refused = this.options.supervisor.diskFull
      ? fails(DISK_FULL.code, DISK_FULL.message)
      : full;
    if (!this.closed)
      this.done(order, asked, { ...(run.stopped ? { status: "cancelled" } : refused), ...none });
  }

  /** Why an attempt that may write is not begun, when it began here before this start of the node. */
  private async ranBefore(order: NanobotStart): Promise<Ended | undefined> {
    const attempt = writingAttempt(order);
    if (!attempt) return undefined;
    this.attemptsKnown ||= await this.attempts.load();
    if (this.attempts.get(attempt)) return ALREADY_RAN;
    return this.attemptsKnown ? undefined : NOT_RECORDED;
  }

  private over(run: Run): void {
    if (this.runs.get(run.key) === run) this.runs.delete(run.key);
    run.over.resolve();
  }

  private async run(run: Run, work: Work): Promise<void> {
    const started = Date.now();
    const { order } = run;
    this.log.info("nanobot started", { runId: order.runId, nanobotId: order.nanobot.id });
    const web = order.tools?.web;
    const limits = { ...NANOBOT_LIMITS, ...order.limits };
    if (!order.operation) run.given = givenBy(order);
    if (web)
      run.tools = new ToolRun({
        job: order.instruction,
        given: run.given,
        limits,
        onStuck: () => this.stop(run, "no_answer"),
        onRefused: (why, fields) =>
          this.log.warn("refused a nanobot's call", { runId: order.runId, why, ...fields }),
      });
    const bounded = run.tools || order.agent || order.operation || order.limits?.seconds;
    const { clock, timeoutMs = bounded ? limits.seconds * 1000 : RUN_MS } = this.options;
    const tooLong = clock.after(timeoutMs, () => this.stop(run, "timeout"));
    const answerNow =
      run.tools &&
      clock.after(timeoutMs - Math.min(ANSWER_MS, timeoutMs / 3), () => run.tools?.over("seconds"));
    let dir: string | undefined;
    let ended: Ended;
    try {
      await mkdir(this.options.runDir, { recursive: true, mode: 0o700 });
      dir = await mkdtemp(join(this.options.runDir, "run-"));
      if (order.operation) {
        const ok = await this.options.operations?.run(
          order.operation,
          work,
          dir,
          () => !!run.stopped,
        );
        if (run.stopped) ended = stoppedAs(run.stopped);
        else if (!ok) ended = fails("operation_failed", "The operation failed.");
        else
          ended = {
            status: "ok",
            outcome: {
              kind: "result",
              summary: "The fixed operation exited with code 0. Its output was not collected.",
              items: [],
            },
          };
      } else {
        ended = order.agent
          ? await this.reasonAsAgent(run, work, dir, order.agent)
          : await this.reason(run, work, dir);
      }
    } catch (error) {
      if (
        error instanceof ModelUnknown ||
        error instanceof RunRefused ||
        error instanceof CliMissing ||
        error instanceof CliLoginMissing
      )
        ended = fails(error.code, error.message);
      else if (order.operation) ended = fails("operation_failed", "The operation failed.");
      else {
        this.log.error("nanobot failed", { runId: order.runId, error: (error as Error).message });
        ended = fails("node_error", "The node could not run the NanoBot.");
      }
      if (run.stopped) ended = stoppedAs(run.stopped);
    }
    tooLong.cancel();
    answerNow?.cancel();
    if (!order.operation)
      run.timing.tell(this.log, {
        runId: order.runId,
        of: order.agent?.mission ? "mission" : order.agent ? "agent_run" : "nanobot",
      });
    this.options.usage?.add(
      run.tally.lines({
        source: "nanobot",
        runId: order.runId,
        nanobotId: order.nanobot.id,
      }),
    );
    if (run.tools) {
      const { reached, calls } = run.tools;
      if (run.stopped === "timeout") reached.add("seconds");
      if (run.stopped === "tokens") reached.add("tokens");
      ended = { ...ended, calls, ...(reached.size ? { reached: [...reached] } : {}) };
      run.tools.close();
    } else if ((bounded || run.spent) && (run.stopped === "timeout" || run.stopped === "tokens")) {
      ended = { ...ended, reached: [run.stopped === "timeout" ? "seconds" : "tokens"] };
    }
    if (run.called || tellsCalls(order))
      ended = { ...ended, calls: [...(run.called?.values() ?? [])] };
    if ((run.missionCalls ?? 0) >= limits.calls)
      ended = { ...ended, reached: [...(ended.reached ?? []), "calls"] };
    // A server may repeat the key it was given: none leaves in what the run tells.
    const hidden = new HiddenValues(
      (await this.options.values?.().catch(() => [])) ?? [],
      await this.options.keys?.().catch(() => []),
    );
    ended = hidden.deep(ended) as Ended;
    if (ended.error)
      ended = { ...ended, error: { ...ended.error, message: sizedError(ended.error.message) } };
    // What a run as its agent had written, when it did not finish: plain text, its end.
    if (order.agent && ended.status !== "ok" && PARTIAL_ENDS.has(run.stopped ?? "")) {
      const partial = partialOf(run.wrote && hidden.hide(run.wrote));
      if (partial) ended = { ...ended, partial };
    }
    // Neither its CLI nor anything that one started runs on.
    await work.close();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    this.over(run);
    // The node is closing: the cloud hands the run out again, here or elsewhere.
    if (run.stopped === "cancelled" && ended.status === "ok")
      ended = { status: "cancelled", usage: ended.usage, calls: ended.calls };
    if (!this.closed) this.done(order, started, ended);
  }

  /** Asks for the outcome, and once more when it could not be used. */
  private async reason(run: Run, work: Work, dir: string): Promise<Ended> {
    const { order } = run;
    if (!run.engine.installed()) return fails("cli_missing", run.engine.missing());
    const { tools } = run;
    if (tools) {
      if (!this.options.tools)
        throw new RunRefused("no_tools", "This node gives a NanoBot no tools.");
      this.options.tools.open(tools);
    }
    const folder = join(dir, "empty");
    await mkdir(folder, { mode: 0o500 });
    const configPath = join(dir, "mcp.json");
    const promptPath = join(dir, "prompt");
    const settingsPath = join(dir, "settings.json");
    const given = tools && this.options.tools ? cliFiles(tools, this.options.tools) : undefined;
    await writePrivateFile(configPath, JSON.stringify({ mcpServers: given?.servers ?? {} }));
    if (given) await writePrivateFile(settingsPath, JSON.stringify(given.settings));
    const told = tools && {
      names: tools.names,
      calls: order.limits?.calls ?? NANOBOT_LIMITS.calls,
      today: new Date(this.options.clock.now()).toLocaleDateString("sv"),
    };
    await writePrivateFile(promptPath, nanobotPrompt(order, told));
    const launch: EngineLaunch = {
      kind: "bare",
      ...(order.model ? { model: order.model } : {}),
      configPath,
      promptPath,
      ...(tools ? { tools: tools.names, settingsPath } : {}),
    };
    let taken = 0;
    const reading = {
      link: (address: string) => (tools ? tools.link(address) : run.given?.get(address)),
      web: tools !== undefined,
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
      const text = tools ? "Do the job now." : nanobotInput(order, wrong);
      const result = await this.ask(run, work, launch, folder, text, judge, shapeOf(tools));
      if (result?.usage) usage = plus(usage, result.usage);
      // What the CLI says of it may quote what it was given.
      if (!run.stopped && !result?.ok) return { ...(await this.unanswered(run, result)), usage };
      if (tools) break;
    }
    if (run.stopped) return { ...stoppedAs(run.stopped), usage };
    if (outcome) return { status: "ok", outcome, usage };
    return { ...fails("bad_outcome", `The NanoBot's answer could not be used: ${wrong}.`), usage };
  }

  /**
   * A run as its agent: the agent's prompt and MCP servers, the chosen
   * connections and the web when the order brings them, in an empty folder and a
   * conversation nothing keeps. Asked once more when its answer could not be used.
   */
  private async reasonAsAgent(
    run: Run,
    work: Work,
    dir: string,
    agent: NanobotAgent,
  ): Promise<Ended> {
    const { order } = run;
    const deps = this.options.agents;
    if (!deps) return fails("no_agent_runs", AGENT_RUNS_OFF);
    if (!run.engine.installed()) return fails("cli_missing", run.engine.missing());
    const { mission } = agent;
    const profile = { ...agent.mcp, loadCliServers: false };
    let files = "";
    /** The mission's servers that are the CLI's own. */
    let own: string[] = [];
    if (mission) {
      // Filter before prepareMcp: unselected servers must not start or resolve secrets.
      const selected = new Set(mission.tools.map((name) => missionToolParts(name)?.server));
      profile.servers = configuredFor(agent, deps.nodeId).filter((s) => selected.has(s.name));
      own = ownServersOf(agent, deps.nodeId);
      // Again: the computer's leave may have been taken back while it waited.
      const refused = await this.ownRefused(own, agent, deps, run.approved);
      if (refused) return refused;
      files = await missionFiles(mission, agent.scope, this.options.allowList);
      if (run.stopped) return stoppedAs(run.stopped);
    }
    const { tools } = run;
    if (tools) {
      if (!this.options.tools)
        throw new RunRefused("no_tools", "This node gives a NanoBot no tools.");
      this.options.tools.open(tools);
    }
    const folder = join(dir, "empty");
    await mkdir(folder, { mode: 0o500 });
    const told = tools && {
      names: tools.names,
      calls: order.limits?.calls ?? NANOBOT_LIMITS.calls,
      today: new Date(this.options.clock.now()).toLocaleDateString("sv"),
    };
    let prepared: Awaited<ReturnType<typeof prepareMcp>>;
    let login: EngineLogin;
    let remote = new Map<string, string>();
    try {
      login = await run.engine.login(agent.cliProfiles);
      if (own.length) {
        remote = (await login.cliServers?.addresses?.(own)) ?? remote;
        if (run.stopped) return stoppedAs(run.stopped);
        if (remote.size !== own.length) return fails("no_tools", NO_SERVER);
      }
      prepared = await prepareMcp({
        mcp: deps.mcp,
        identity: {
          category: "nanobot",
          accountId: deps.accountId,
          agentId: agent.id,
          ...(agent.scope ? { scope: agent.scope } : {}),
          ...(agent.workspace ? { workspaceId: agent.workspace.id } : {}),
        },
        // The CLI's own servers are never loaded as such: a mission's are given one by one below.
        profile,
        secretAddresses: run.engine.capabilities.secretAddresses,
        secrets: deps.secrets,
        nodeId: deps.nodeId,
        dir,
        root: this.options.runDir,
        systemPrompt: agentRunPrompt({ ...order, agent }, told),
        logger: this.log,
        ...(agent.connections?.length ? { connections: agent.connections } : {}),
        ...(deps.commands ? { commands: deps.commands } : {}),
      });
    } catch (error) {
      if (
        error instanceof McpConfigError ||
        error instanceof ProfileUnavailable ||
        error instanceof CliLoginMissing
      )
        return fails(error.code, error.message);
      throw error;
    }
    try {
      run.agentToken = prepared.token;
      if (run.stopped) return stoppedAs(run.stopped);
      const { configPath, promptPath } = prepared;
      if (!promptPath) throw new Error("prepareMcp wrote no prompt file");
      const given = tools && this.options.tools ? cliFiles(tools, this.options.tools) : undefined;
      const settingsPath = join(dir, "settings.json");
      if (given || remote.size) {
        // Beside the agent's servers in the config the node wrote: the run's own tools, and the
        // CLI's servers a mission reads, by address alone, as the CLI holds their logins.
        const config = (await Bun.file(configPath).json()) as { mcpServers: object };
        const urls = [...remote].map(([name, url]) => [name, { type: "http", url }]);
        config.mcpServers = {
          ...config.mcpServers,
          ...Object.fromEntries(urls),
          ...given?.servers,
        };
        await writePrivateFile(configPath, JSON.stringify(config));
      }
      if (given) await writePrivateFile(settingsPath, JSON.stringify(given.settings));
      const servers = [...prepared.servers, ...remote.keys(), ...(given ? [RUN_SERVER] : [])];
      const builtIn = tools ? [CLI_SEARCH] : [];
      // The devpit MCP has no tools here and the connection relay only permits reads.
      const connections = (agent.connections ?? []).map((s) => s.name);
      const whole = mission ? [DEVPIT_MCP_NAME, ...connections] : servers;
      const launch: EngineLaunch = {
        kind: "agent_run",
        env: login.env,
        ...(order.model ? { model: order.model } : {}),
        configPath,
        promptPath,
        servers: whole,
        ...(mission ? { exactTools: mission.tools } : {}),
        builtIn,
        ...(given ? { settingsPath } : {}),
      };
      const reading = {
        link: (address: string) => (tools ? tools.link(address) : run.given?.get(address)),
        web: tools !== undefined,
        agent: true,
      };
      let usage: StreamResult["usage"];
      let outcome: NanobotOutcome | undefined;
      let wrong: string | undefined;
      let again = true;
      const judge = (result: StreamResult): string | undefined => {
        const read = readOutcome(result.result ?? "", order.fields, reading);
        if ("outcome" in read) {
          outcome = read.outcome;
          return undefined;
        }
        wrong = read.wrong;
        this.log.warn("a nanobot's answer could not be used", { runId: order.runId, wrong });
        // What it found is in its conversation, which goes on: it is told once more.
        if (!again) return undefined;
        again = false;
        return nanobotAgain(wrong);
      };
      const offered = (name: string) =>
        builtIn.includes(name) || servers.some((server) => name.startsWith(`mcp__${server}__`));
      const shape: Shape = {
        names: mission?.tools ?? tools?.names ?? [],
        // Init lists everything a server offers, including tools dontAsk will refuse.
        offered,
        fits: mission
          ? (name) =>
              mission.tools.includes(name) ||
              connections.some((server) => name.startsWith(`mcp__${server}__`))
          : offered,
        servers,
        required: mission ? [...profile.servers.map((s) => s.name), ...own] : undefined,
        devpit: true,
        open: true,
      };
      const input = agentRunInput(mission, files);
      // On disk before the CLI has its job: a node that starts again does not run it twice.
      const attempt = writingAttempt(order);
      if (attempt && !(await this.attempts.began(attempt))) {
        this.attempts.forget(attempt);
        return NOT_RECORDED;
      }
      const result = await this.ask(run, work, launch, folder, input, judge, shape);
      if (result?.usage) usage = result.usage;
      if (run.stopped) return { ...stoppedAs(run.stopped), usage };
      if (!result?.ok) return { ...(await this.unanswered(run, result, login.env)), usage };
      if (outcome) return { status: "ok", outcome, usage };
      return {
        ...fails("bad_outcome", `The NanoBot's answer could not be used: ${wrong}.`),
        usage,
      };
    } finally {
      // Its token and its config, which may hold resolved secrets, live only as long as the run.
      await prepared.dispose().catch(() => {});
    }
  }

  /**
   * Checks and uses the operator's approval of a mission's tools, when its order has one or needs
   * one: why the run may not go on, if it may not. An approval is used up last, so an order
   * refused for anything else leaves it good.
   */
  private async admit(run: Run, agent: NanobotAgent): Promise<Ended | undefined> {
    const { mission, missionTools: signed } = agent;
    const { agents: deps, approvals } = this.options;
    if (!mission || !deps) return undefined;
    const { ask } = missionToolsBy(
      mission.tools,
      configuredFor(agent, deps.nodeId).map((s) => s.name),
    );
    // One that only reads is checked when it runs, as ever.
    if (!signed && !ask.length) return undefined;
    const own = ownServersOf(agent, deps.nodeId);
    // With an approval, whether it names them all is seen below.
    const refused = await this.ownRefused(own, agent, deps, signed && ask);
    if (refused) return refused;
    if (!signed) return undefined;
    const { grant } = signed;
    const no = (why: string) => {
      this.log.warn("refused the approval of a mission's tools", {
        runId: run.order.runId,
        grantId: grant.id,
        why,
      });
      return fails("approval_invalid", `The approval of the mission's tools is not good: ${why}.`);
    };
    const other = otherThanApproved(run.order, agent, deps.nodeId, ask, grant);
    if (other) return no(other);
    const good = await approvals?.claimMissionTools(signed).catch(() => false);
    if (!good) return no("its signature, its time or its one use does not hold on this computer");
    run.approved = grant.tools;
    this.log.info("approval of a mission's tools used", {
      runId: run.order.runId,
      grantId: grant.id,
      approvalId: grant.approvalId,
      tools: grant.tools.join(","),
    });
    return undefined;
  }

  /** Why a mission may not have these servers of the CLI's own, if it may not. */
  private async ownRefused(
    own: string[],
    agent: NanobotAgent,
    { commands, nodeId }: AgentRunDeps,
    /** Its tools the operator approved, by their whole names. */
    approved: string[] = [],
  ): Promise<Ended | undefined> {
    const { mcp, mission } = agent;
    if (!own.length) return undefined;
    // One the profile has for another computer is not the CLI's of the same name.
    const kept = [...(mcp.cliServersOff ?? []), ...mcp.servers.map((s) => s.name)];
    if (!mcp.loadCliServers || own.some((name) => kept.includes(name)))
      return fails("no_tools", NO_SERVER);
    if (!(await commands?.cliServersAllowed()))
      return fails(
        "mcp_not_allowed",
        "This node does not allow the CLI's own MCP servers. If you want that, run: devpit-node mcp cli-servers allow",
      );
    // Their tools may write with the operator's own login: only what is named as a read goes,
    // or what the operator approved by name, unless it says itself that it writes.
    const { ask, never } = missionToolsBy(
      mission?.tools ?? [],
      configuredFor(agent, nodeId).map((s) => s.name),
    );
    if (never.length) return fails("mission_invalid", `Not tools that only read: ${named(never)}.`);
    const unasked = ask.filter((tool) => !approved.includes(tool));
    return unasked.length
      ? fails("mission_invalid", `Not approved by the operator: ${named(unasked)}.`)
      : undefined;
  }

  /** Why the CLI gave no answer. What it says of it may quote what it was given, so it is not told. */
  private async unanswered(
    { engine }: Run,
    result: StreamResult | undefined,
    env?: Record<string, string | undefined>,
  ): Promise<Ended> {
    if (!result?.noLogin) return fails("cli_error", `${engine.name} could not answer.`);
    const { code, message } = await engine.refused(env);
    return fails(code, message);
  }

  /**
   * One run of the CLI: how it ended, if it did. Each good answer goes to
   * `judge`, and what that returns is said to it in the same conversation.
   */
  private async ask(
    run: Run,
    work: Work,
    launch: EngineLaunch,
    cwd: string,
    text: string,
    judge: (result: StreamResult) => string | undefined,
    shape: Shape,
  ): Promise<StreamResult | undefined> {
    if (run.stopped) return;
    run.timing.spawning();
    run.tally.spawning();
    const proc = await run.engine.open(launch, (cmd, env) => work.spawn(cmd, { cwd, env }));
    // Stopped while it started: nothing had its processes to end yet.
    if (run.stopped) await work.stop();
    else proc.say(text);
    const { tools } = run;
    // With tools it may be told once more, in the conversation that holds what it found.
    if (run.stopped || !shape.open) await proc.hangUp();
    const { names, servers } = shape;
    /** What the CLI said it started with: the tools and the server it was given, each said. */
    let bare = false;
    let serverless = false;
    /** Calls of what it was not given: the CLI refuses them, or it is stopped. */
    const outside = new Set<string>();
    const searches = new Set<string>();
    const found = new Map<string, string[]>();
    /** A mission's calls not answered yet: each counts as failed until it is. */
    const waiting = new Map<string, NonNullable<NanobotDone["calls"]>[number]>();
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
    for await (const item of proc.items) {
      run.timing.hear(item);
      run.tally.hear(item);
      if (item.kind === "setup") {
        bare =
          item.permissionMode === "dontAsk" &&
          item.tools?.every(shape.offered ?? shape.fits) === true;
        if (!bare) more(item.kind);
        else if (!names.every((name) => item.tools?.includes(name)))
          this.without(run, item.tools ?? []);
      }
      if (item.kind === "mcp") {
        serverless = item.servers.every(({ name }) => servers.includes(name));
        if (!serverless) more(item.kind);
        if (
          shape.required?.some(
            (name) => !item.servers.some((s) => s.name === name && s.status === "connected"),
          )
        )
          this.stop(run, "no_tools");
        const devpit = item.servers.find(({ name }) => name === DEVPIT_MCP_NAME);
        if (shape.devpit && (!devpit || devpit.status === "failed")) {
          this.log.error("the CLI did not connect to the devpit MCP", { runId: run.order.runId });
          this.stop(run, "no_tools");
        }
      }
      if (item.kind === "spent") {
        tools?.spend(item.id, item.tokens);
        if (run.spent) this.spend(run, item.id, item.tokens);
      }
      if (run.order.agent && item.kind === "event" && item.event.kind === "text")
        run.wrote = keepEnd(`${run.wrote ?? ""}\n\n${item.event.text}`);
      if (item.kind === "event" && item.event.kind === "tool_use") {
        const { name, toolUseId } = item.event;
        if (shape.none) more(item.event.kind);
        else if (name === CLI_SEARCH && tools) {
          searches.add(toolUseId);
          tools.calling(name, item.event.input, toolUseId);
        } else if (!shape.fits(name)) outside.add(toolUseId);
        else if (run.order.agent?.mission) {
          run.missionCalls = (run.missionCalls ?? 0) + 1;
          const call = tally(run, name);
          if (call) waiting.set(toolUseId, call);
          if (run.missionCalls > (run.order.limits?.calls ?? NANOBOT_LIMITS.calls))
            this.stop(run, "no_answer");
        } else tools?.calling(name, item.event.input);
      }
      if (item.kind === "found" && searches.has(item.toolUseId))
        found.set(item.toolUseId, item.urls);
      if (item.kind === "event" && item.event.kind === "tool_result") {
        const { toolUseId, isError } = item.event;
        if (outside.has(toolUseId) && !isError) more(item.event.kind);
        const call = waiting.get(toolUseId);
        if (waiting.delete(toolUseId) && call && !isError) {
          call.ok++;
          call.failed--;
        }
        // A CLI that does not ask the node before it searches keeps to no limit.
        const asked = searches.delete(toolUseId);
        if (asked && !tools?.searched(toolUseId, !isError, found.get(toolUseId)))
          this.without(run, []);
      }
      if (item.kind === "result") {
        // An answer from a CLI that never said what it started with.
        if (item.result.ok && !(bare && serverless)) more(item.kind);
        const again = item.result.ok && !run.stopped ? judge(item.result) : undefined;
        result = { ...item.result, usage: sum(result, item.result, shape.open) };
        if (again) {
          run.tally.again();
          proc.say(again);
        } else if (shape.open) await proc.hangUp();
      }
    }
    const code = await proc.exited;
    return code !== 0 && result?.ok ? { ok: false, usage: result.usage } : result;
  }

  /** Stop at the token budget, counting each streamed model message only once. */
  private spend(run: Run, message: string, tokens: number): void {
    const spent = run.spent;
    if (!spent) return;
    spent.set(message, Math.max(tokens, spent.get(message) ?? 0));
    const limit = run.order.limits?.tokens ?? NANOBOT_LIMITS.tokens;
    if ([...spent.values()].reduce((a, b) => a + b, 0) >= limit) {
      this.log.warn("a nanobot came to its tokens", { runId: run.order.runId });
      this.stop(run, "tokens");
    }
  }

  /** Ends a run whose CLI does not have the tools it was to have. */
  private without(run: Run, has: string[]): void {
    const searchless = run.tools !== undefined && !has.includes(CLI_SEARCH);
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
    if (run.agentToken) this.options.agents?.mcp.revoke(run.agentToken);
    run.tools?.close();
    this.options.supervisor.leave("extraction", run.key);
    run.work?.stop().catch((error: Error) => {
      this.log.warn("could not end a nanobot's processes", { error: error.message });
    });
  }

  private done(order: NanobotStart, started: number, ended: Ended): void {
    const { runId, attemptId } = order;
    const { usage, error, outcome, status, reached, calls, partial } = ended;
    const message: NanobotDone = {
      v: PROTOCOL_MAJOR,
      type: "nanobot.done",
      runId,
      ...(attemptId ? { attemptId } : {}),
      status,
      ...(outcome ? { outcome } : {}),
      ...(error ? { error } : {}),
      ...(usage ? { usage } : {}),
      ...(reached ? { reached } : {}),
      ...(calls ? { calls } : {}),
      ...(partial ? { partial } : {}),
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
    // With no room, or not wanted any more, the same order later is new work; an attempt that
    // was cancelled is over.
    if (
      error?.code !== "limit" &&
      error?.code !== DISK_FULL.code &&
      error?.code !== "operation_invalid" &&
      (status !== "cancelled" || attemptId)
    )
      this.keep(keyOf(order), message, order.agent?.missionTools?.grant.id);
    this.options.node.send(message);
  }

  /** Kept in memory alone, in case the connection it went out on was already gone. */
  private keep(key: string, message: NanobotDone, grantId?: string): void {
    const now = Date.now();
    this.ended.set(key, { at: now, message, grantId });
    for (const [old, { at }] of this.ended)
      if (this.ended.size > MAX_KEPT || now - at > KEPT_MS) this.ended.delete(old);
  }

  /** Ends every run and takes no other; their processes are gone when this settles. */
  async stopAll(): Promise<void> {
    this.closed = true;
    const all = [...this.runs.values()];
    for (const run of all) this.stop(run, "cancelled");
    await Promise.all(all.map((run) => run.work?.stop()));
    if (!this.options.usage) return;
    // Each then writes down what it used; one that does not come to it holds nothing up.
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, LAST_MS);
    await Promise.race([Promise.all(all.map((run) => run.over.promise)), promise]);
    clearTimeout(timer);
  }
}

function fails(code: string, message: string): Ended {
  return { status: "error", error: { code, message } };
}

const STOPPED: Record<Stopped, string> = {
  timeout: "The NanoBot took too long and was stopped.",
  tokens: "The NanoBot came to the tokens it may use and was stopped.",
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
    settings: {
      env: WITH_HOOKS,
      hooks: { PreToolUse: [{ matcher: CLI_SEARCH, hooks: [hook] }] },
    },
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

const AGENT_RUNS_OFF = "This node does not run a NanoBot as its agent.";

/** Why a run as its agent is refused before it starts; undefined when it may start. */
function agentRefusal(agent: NanobotAgent, order: NanobotStart, can: boolean): Ended | undefined {
  if (order.items.length || order.answers.length)
    return fails("agent_with_items", "A NanoBot's run as its agent brings no items or answers.");
  if (!can) return fails("no_agent_runs", AGENT_RUNS_OFF);
  if (agent.mission !== undefined) {
    if (!nanobotAgent.safeParse(agent).success || order.tools?.since)
      return fails("mission_invalid", "Invalid NanoBot mission or context.");
    if (agent.mission.project && !projectRefInScope(agent.scope, agent.mission.project))
      return fails("outside_scope", "The mission project is outside the agent's scope.");
  }
  // A page may carry instructions: what reads it has nothing private to give away.
  const holds = Boolean(agent.mission || agent.connections?.length || agent.mcp.servers.length);
  if (order.tools?.web && holds)
    return fails("web_with_private", "A run that searches the web is given nothing private.");
  return undefined;
}

/** Tools as an error names them: it holds no more than 2,000 characters. */
const named = (tools: string[]) => tools.join(", ").slice(0, 1500);

/** The servers of an agent's profile that this node has. */
const configuredFor = ({ mcp }: NanobotAgent, nodeId: string) =>
  mcp.servers.filter((s) => !s.nodeId || s.nodeId === nodeId);

/** The servers a mission names that its agent's profile does not have here: the CLI's own. */
function ownServersOf(agent: NanobotAgent, nodeId: string): string[] {
  const configured = configuredFor(agent, nodeId).map((s) => s.name);
  const servers = (agent.mission?.tools ?? []).flatMap((t) => missionToolParts(t)?.server ?? []);
  return [...new Set(servers)].filter((name) => !configured.includes(name));
}

/** What of an order is not what the operator approved; undefined when all of it is. */
function otherThanApproved(
  order: NanobotStart,
  agent: NanobotAgent,
  nodeId: string,
  /** The mission's tools that need the approval. */
  ask: string[],
  grant: NonNullable<NanobotAgent["missionTools"]>["grant"],
): string | undefined {
  if (grant.nodeId !== nodeId) return "it is for another computer";
  if (grant.runId !== order.runId) return "it is for another run";
  if (grant.nanobotId !== order.nanobot.id) return "it is for another NanoBot";
  if (grant.agentId !== agent.id) return "it is for another agent";
  const [profile = DEFAULT_PROFILE, ...others] = agent.cliProfiles ?? [];
  if (others.length || grant.cliProfile !== profile) return "it is for another CLI profile";
  if (grant.tools.length !== ask.length || !ask.every((tool) => grant.tools.includes(tool)))
    return "it does not name exactly the tools that need it";
  const digest = new Bun.CryptoHasher("sha256").update(missionOrderText(order)).digest("hex");
  return grant.orderDigest === digest ? undefined : "the order is not the one approved";
}

/** A tool's name and its server's, as `nanobot.done` may carry them. */
const COUNTED = /^mcp__([A-Za-z0-9_-]{1,64}?)__([A-Za-z0-9_.-]{1,128})$/;
/** As many tools as `nanobot.done` counts. */
const MAX_COUNTED = 64;

/** Counts a mission's call, as failed until it is answered. A name the model made up may not fit. */
function tally(run: Run, name: string) {
  const [, server, tool] = COUNTED.exec(name) ?? [];
  if (!server || !tool) return undefined;
  run.called ??= new Map();
  const call = run.called.get(name) ?? { tool, server, ok: 0, failed: 0 };
  if (!run.called.has(name) && run.called.size >= MAX_COUNTED) {
    // One the mission names is never left out for those of its connections, which only read.
    const named = run.order.agent?.mission?.tools ?? [];
    const other = [...run.called.keys()].find((one) => !named.includes(one));
    if (!named.includes(name) || !other) return undefined;
    run.called.delete(other);
  }
  call.failed++;
  run.called.set(name, call);
  return call;
}

/** What a run is and may call, as the CLI is held to it. */
type Shape = {
  /** Its own tools, by the CLI's names: each must be there. */
  names: string[];
  /** Servers whose selected tools must be available at startup. */
  required?: string[];
  /** What a server may list at startup, when different from what may run. */
  offered?: (name: string) => boolean;
  /** Whether the CLI may call a tool of this name. */
  fits: (name: string) => boolean;
  /** The MCP servers it may start. */
  servers: string[];
  /** The devpit MCP must be connected. */
  devpit: boolean;
  /** The conversation stays open after an answer, to be told once more. */
  open: boolean;
  /** It may call nothing at all. */
  none?: boolean;
};

/** A run that reasons over what the cloud collected: its order's tools, or none. */
function shapeOf(tools: ToolRun | undefined): Shape {
  const names = tools?.names ?? [];
  return {
    names,
    fits: (name) => names.includes(name),
    servers: tools ? [RUN_SERVER] : [],
    devpit: false,
    open: tools !== undefined,
    none: tools === undefined,
  };
}

/** The ends of a run as its agent that bring what it wrote so far. */
const PARTIAL_ENDS = new Set<string>(["cancelled", "timeout", "tokens", "no_answer"]);

/** Of what a run writes, as much is kept as a partial may hold, and some to clean. */
const keepEnd = (text: string) => text.slice(-2 * NANOBOT_PARTIAL_CHARS);

/** The end of what a run wrote, as plain text that fits `partial`. */
function partialOf(wrote: string | undefined): string | undefined {
  if (!wrote) return undefined;
  const plain = plainText(wrote, true).trim();
  const end = plain.slice(-NANOBOT_PARTIAL_CHARS).replace(/^[\uDC00-\uDFFF]/, "");
  return end || undefined;
}
