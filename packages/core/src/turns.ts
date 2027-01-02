import { mkdir, rm } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import {
  CHAT_SEARCH,
  type ConnectorUse,
  cliToken,
  type ErrorInfo,
  INPUT_FILES,
  INPUT_IMAGES,
  MEMORY_CLOUD,
  type MemoryCaller,
  type NodeToCloud,
  PDF_CLIS,
  PROTOCOL_MAJOR,
  TURN_KEEP,
  TURN_KEPT_SEC,
  TURN_WITHDRAW,
  type TurnDone,
  type TurnEvent,
  type TurnStart,
  type TurnWithdraw,
  type TurnWithdrawn,
  type WorkPriority,
} from "@devpit/protocol";
import type { Approvals } from "./approvals.ts";
import type { TouchedFiles } from "./chat-files.ts";
import { claudeConfigDir } from "./claude/config-dir.ts";
import { type Connectors, connectorsSaid } from "./claude/connectors.ts";
import { ClaudeEngine } from "./claude/engine.ts";
import type { ClaudeProfiles } from "./claude/profiles.ts";
import { type CliServers, leftOut, straysIn } from "./claude/servers.ts";
import { ProfileSkills } from "./claude/skills.ts";
import type { ToolRefresh } from "./claude/tool-refresh.ts";
import { sized, sizedError, sizedResult } from "./cli-output.ts";
import { type Alarm, Clock } from "./clock.ts";
import { Conversations } from "./conversations.ts";
import {
  CliLoginMissing,
  CliMissing,
  type Engine,
  ModelMissing,
  ModelUnknown,
  ProfileUnavailable,
  type StreamResult,
} from "./engine.ts";
import { shellQuote } from "./exec.ts";
import { gitBash, guarded } from "./git-bash.ts";
import { HiddenValues } from "./hide-values.ts";
import { KeptEnds } from "./kept-ends.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { McpCommands } from "./mcp/commands.ts";
import { McpConfigError } from "./mcp/config.ts";
import { markData } from "./mcp/data.ts";
import { type PreparedMcp, prepareMcp } from "./mcp/launch.ts";
import { toolPrefix } from "./mcp/names.ts";
import type { McpReads } from "./mcp/reads.ts";
import {
  type ConnectorAnswer,
  type ConnectorCall,
  errorOutcome,
  type McpServer,
  type ProcessIdentity,
  textOutcome,
} from "./mcp/server.ts";
import { type CloudMemory, readsOutside } from "./memory/cloud.ts";
import { OutsideMarks } from "./memory/outside.ts";
import type { DevpitNode } from "./node.ts";
import { type People, PeopleError } from "./people/people.ts";
import { profileBlock } from "./profile.ts";
import { isStatusCheck, turnInput, turnSystemPrompt } from "./prompts.ts";
import type { Ask, Waiting } from "./queue.ts";
import { lower } from "./queue.ts";
import { type Ending, RanTurns } from "./ran-turns.ts";
import { OUTSIDE_SCOPE, outsideScope, projectRefInScope, scopeWithLink } from "./scope.ts";
import type { SecretStore } from "./secrets.ts";
import { deletes } from "./sessions/mcp-deletes.ts";
import { mayReadUnasked, readsOnly, unaskedTools } from "./sessions/mcp-reads.ts";
import type { PermissionPolicy } from "./sessions/permissions.ts";
import type { SourceChoice } from "./sessions/sources.ts";
import { Supervisor, type Work } from "./supervisor.ts";
import { Timing } from "./timing.ts";
import { ToldTools } from "./told-tools.ts";
import { TurnFiles } from "./turn-files.ts";
import { TurnImages } from "./turn-images.ts";
import { windows } from "./windows/path.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** How long text deltas are joined before one turn.event carries them. */
const DELTA_FLUSH_MS = 100;
/** The protocol's ceiling for one text_delta. */
const MAX_DELTA = 64_000;
/** Longer than the cloud waits for a turn whose computer is away. */
const KEPT_ENDS_MS = TURN_KEPT_SEC * 1000 + 5 * 60_000;
/** How long a connection being made has to come through before turns away too long are stopped. */
const BACK_MS = 1_000;
/** How long a turn's CLI has to say which MCP servers it has, before it is told anything: it answers late on a busy computer. */
const SERVERS_MS = 30_000;
/** And how much longer the slow ones have to connect: later, they come while it works. */
const SETTLE_MS = 4_000;
/** How long one asked to end by the end of its input has. */
const ENDS_MS = 3_000;
/** How often a CLI starts again to do without a server, before it starts with none of its own. */
const MAX_STARTS = 3;

/** Why a turn sent again is not run again, by how it ended here: the operator reads it. */
const ENDED: Record<Ending | "unknown", string> = {
  ok: "It finished, and its answer may not have reached devpit Agents.",
  error: "It ended with an error.",
  cancelled: "It was cancelled.",
  stopped: "It was stopped when the connection dropped.",
  unknown: "How it ended is not known.",
};
const alreadyRan = (end: Ending | "unknown"): ErrorInfo => ({
  code: "already_ran",
  message: `This message already ran on the computer, so it was not run again. ${ENDED[end]} Check what it did before you send it again.`,
});

/** The node could not write down that the turn was to run, so its CLI was given nothing. */
class NotRecorded extends Error {
  readonly code = "not_recorded";
  constructor() {
    super(
      "This message was not run: the computer could not write it down first, so it might have run twice. Its disk may be full. Once that is solved, send it again.",
    );
  }
}

/** An error message as one line the protocol accepts: no control, format or separator character. */
function oneLine(text: string): string {
  return text
    .replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .trim()
    .slice(0, 2000);
}

export type TurnsOptions = {
  node: DevpitNode;
  /** Told each agent's scope, which holds for the files the chat may ask for. */
  touched?: TouchedFiles;
  mcp: McpServer;
  secrets: SecretStore;
  /** Every value kept here, to hide them in what leaves. */
  values?: () => Promise<string[]>;
  /** Those of services, which no turn tells in any form. */
  keys?: () => Promise<string[]>;
  agentsDir: string;
  /** Where the node keeps which config dir each agent's CLI conversations were made under. */
  conversationsDir: string;
  /** Where each agent's turn keeps its MCP config and prompt: outside every working folder. */
  runDir: string;
  /** The operator's MCP allowances: stdio commands and http origins. */
  commands?: McpCommands;
  /** The lookups of other servers the operator lets run unasked; without it, none. */
  mcpReads?: Pick<McpReads, "path" | "noteAsked">;
  /** What the CLI has of its own, as last listed; a turn never waits for a list. */
  cliServers?: Pick<CliServers, "known" | "last">;
  /**
   * Lets a turn of the operator's use the CLI's own servers (`turn.start.connectors`): the
   * program its hook runs, the node's ceiling and who asks for a click. Without it none does.
   */
  connectors?: {
    hookCommand: string[];
    permissions: Pick<PermissionPolicy, "get">;
    permit: Approvals["permit"];
  };
  /** The profiles the cloud may name for a turn; without it, a turn that names one is refused. */
  profiles?: Pick<ClaudeProfiles, "choose">;
  /** Keeps the people of a team apart; without it, a turn for one is refused. */
  people?: People;
  /** Has a conversation that goes on use the devpit tools as they are now. */
  toolRefresh?: ToolRefresh;
  /** How long the CLI has to say which MCP servers it has (tests). */
  serversMs?: number;
  accountId: string;
  nodeId: string;
  claudeBin: () => string | undefined;
  /** The CLIs turns may run with besides Claude Code, which is made of the options above. */
  engines?: Engine[];
  /** Which of the CLI's own settings turns load; without it, only the operator's (`user`). */
  sources?: { get(): Promise<SourceChoice> };
  /** The memory the cloud keeps, told what a turn's conversation read. */
  cloudMemory?: Pick<CloudMemory, "marking">;
  logger?: Logger;
  /** What the node runs and how much of it; its own when not given. */
  supervisor?: Supervisor;
  /** The turns that ran here before; those of this process alone when not given. */
  ran?: RanTurns;
  clock?: Clock;
  timeoutMs?: number;
  /** How long turns go on without a connection to a cloud that waits for them. */
  keptMs?: number;
  /** How often it looks whether the network is back (tests). */
  networkMs?: number;
  /** How long an agent rests before its conversation is compacted, and past how many tokens (tests). */
  restsMs?: number;
  longAtRest?: number;
  /** How long a minute of a limit lasts (tests). */
  minuteMs?: number;
  env?: Record<string, string | undefined>;
};

/**
 * Whether a turn brings the operator's own message. Work an agent hands on has their source too,
 * from that agent, and their click on a card comes as a report.
 */
const isOperators = ({ source, from }: TurnStart["input"]) =>
  source === "operator" && (from?.kind ?? "operator") === "operator";

/** What a turn is for, from who wrote its input: the cloud may say it matters less, never more. */
export function turnPriority({ input, priority }: TurnStart): WorkPriority {
  const own =
    input.source === "schedule"
      ? "schedule"
      : input.source === "nanobot"
        ? "background"
        : isOperators(input)
          ? "operator"
          : "agent";
  return lower(own, priority ?? own);
}

/** Minutes a turn's CLI may say nothing when the cloud names no limit. */
const STALLED_MINUTES = 10;

/**
 * Tells a turn's CLI by its arguments: one a node started with a config in
 * this node's own `runDir`, as no other program is.
 */
export function turnOf(runDir: string): (args: string[]) => boolean {
  return (args) => (args[args.indexOf("--mcp-config") + 1] ?? "").startsWith(runDir + sep);
}

type Running = {
  agentId: string;
  /** Whom it is for, on a team's computer. */
  personId?: string;
  priority: WorkPriority;
  /** Its place among what the node runs, and its CLI's processes; none while it waits for one. */
  work?: Work;
  /** The CLI session it resumes, held so no other turn resumes it at once. */
  resume?: string;
  /** Its devpit MCP token, revoked the moment the turn is cancelled or lost. */
  token?: string;
  cancelled: boolean;
  /** The cloud took it back before it started: each answer it is owed once the turn is gone. */
  withdrawn?: (() => void)[];
  /** Taken out of the queue for what the operator asked of the same agent. */
  passed?: boolean;
  /** Has it wait no more for the compaction of its conversation at rest. */
  letGo?: (() => void) | undefined;
  timedOut: boolean;
  /** Ended because its CLI said nothing for this many minutes. */
  stalled?: number;
  /** What the cloud is told of its tools. */
  told?: ToldTools;
  /** When its CLI last wrote anything, and its tool calls with no result yet. */
  heardAt: number;
  openTools: Set<string>;
  /** How it uses the CLI's own servers, when the operator's request is behind it. */
  connectors?: { use: ConnectorUse; now?: Connectors; cliProfile?: string };
  /** What the CLI said of its servers as the turn began. */
  servers?: Connectors;
  /** Its connection dropped and the cloud waits for it no more: nothing more is sent. */
  lost?: boolean;
  /**
   * Whether its CLI conversation read the web, a service or a NanoBot's result,
   * from its start: undefined while that is not known.
   */
  outside?: boolean;
  /** Its message came with documents. */
  files?: boolean;
  /** Those of the profile it runs under, when it has what the CLI has of its own. */
  skills?: ProfileSkills;
};

/**
 * How a turn may use the CLI's own servers: the cloud's word, held to what the turn's input
 * says it is. Only the operator's request, or their click on a question about it, counts.
 */
export function connectorsOf(message: TurnStart): ConnectorUse | undefined {
  const { source, from } = message.input;
  const asked = source === "operator" || (source === "report" && from?.kind === "operator");
  return asked && !message.personId && message.mcp.loadCliServers ? message.connectors : undefined;
}

/** The hook that has the node decide on each tool of a server the turn was not given. */
function connectorHooks(program: string[], configPath: string, given: string[]) {
  const names = given.map((name) => toolPrefix(name)).join("|");
  const command = guarded([...program, "Connector", configPath].map(shellQuote).join(" "));
  return {
    PreToolUse: [
      {
        matcher: `^(?!${names})mcp__.*`,
        // Any way it fails but this one would let the call go by the CLI's own rules.
        hooks: [{ type: "command", command: `{ cd / && ${command}; } || exit 2`, timeout: 60 }],
      },
    ],
  };
}

/**
 * The tokens a conversation may hold before a turn has it compacted, which takes about
 * a minute. The operator's own message waits for it only when it is much longer.
 */
const LONG = 150_000;
const LONG_FOR_OPERATOR = 250_000;

/** How long a turn that did nothing waits for the network to come back. */
const NETWORK_BACK_MS = 5 * 60_000;

/**
 * An agent that did nothing for this long has a conversation of more than so many tokens
 * compacted, with nobody waiting for it: the next turn starts at once and reads less. The
 * Assistant coordinates, and keeps less at hand than who does the work.
 */
const RESTS_MS = 60_000;
const LONG_AT_REST = 80_000;
const LONG_AT_REST_ASSISTANT = 60_000;

/** Stands for the compaction before a turn, among the calls its CLI waits on. */
const COMPACTING = "compacting";

/** A turn's end as the cloud is told it: how, when it started and with what. */
type Told = [
  status: TurnDone["status"],
  started: number,
  extra?: Partial<StreamResult> & {
    error?: ErrorInfo;
    restarted?: TurnRestart;
    cliProfile?: string;
    startId?: string;
    measured?: TurnDone["measured"];
  },
];

/** Why a turn began a new CLI conversation instead of the one the cloud named. */
type TurnRestart = NonNullable<TurnDone["restarted"]>;

/** A conversation at rest. */
type Rest = {
  /** Lets it go; what compacts it is gone when this settles. */
  stop: () => Promise<void>;
  /** Until its compaction is over; undefined while that has not begun. */
  over: () => Promise<void> | undefined;
  /** Whether its compaction has a place among the turns, and was not told to stop. */
  holds: () => boolean;
};

/** Agent turns (N2.1, N2.3): one headless CLI process per turn, in the agent's home. */
export class Turns {
  private running = new Map<string, Running>();
  private readonly engines: Engine[];
  /** Each turn until all of it is over, with whom it is for. */
  private readonly starts = new Map<Promise<void>, string | undefined>();
  /** Conversations to be compacted while nobody waits for them. */
  private readonly resting = new Map<string, Rest>();

  /** What the node knows of a turn's process for the memory: whether its conversation read from outside. */
  private marksOf(identity: ProcessIdentity): MemoryCaller | undefined {
    const running = identity.turnId ? this.running.get(identity.turnId) : undefined;
    if (!running || identity.category === "session") return undefined;
    return running.outside === false ? { outside: false } : {};
  }
  private readonly log: Logger;
  private readonly clock: Clock;
  private readonly supervisor: Supervisor;
  /** Conversations known to have read from outside, whatever their file says. */
  private readonly outside: OutsideMarks;
  /** Pictures sent for turns that have not started yet. */
  private readonly images = new TurnImages();
  private readonly files = new TurnFiles();
  private readonly ran: RanTurns;
  /** How the last turns ended, to say again: what went out as a connection dropped may be lost. */
  private readonly kept = new KeptEnds(KEPT_ENDS_MS);
  private away: Alarm | undefined;
  /** What was said from here on may not have reached the cloud: its connection dropped. */
  private unsureSince = 0;

  constructor(private readonly options: TurnsOptions) {
    this.log = options.logger ?? silentLogger;
    this.ran = options.ran ?? new RanTurns();
    this.engines = [
      new ClaudeEngine({
        bin: options.claudeBin,
        env: () => options.env,
        profiles: options.profiles,
        cliServers: options.cliServers,
        toolRefresh: options.toolRefresh,
      }),
      ...(options.engines ?? []),
    ];
    this.clock = options.clock ?? new Clock();
    this.supervisor =
      options.supervisor ??
      new Supervisor({ limit: () => options.node.settings.limits.maxTurns, logger: this.log });
    // No agent's id has a dot.
    this.outside = new OutsideMarks(join(options.conversationsDir, "outside.list.json"));
    options.mcp.onServed(({ turnId, category }, call) => {
      if (turnId && category !== "nanobot") this.running.get(turnId)?.told?.served(call);
    });
    options.mcp.onConnector((identity, call) => this.mayCall(identity, call));
    options.node.on("turn.start", (m) => {
      if (!m.personId) options.touched?.scoped(m.agent.id, m.agent.scope);
      const run = this.start(m).finally(() => this.starts.delete(run));
      this.starts.set(run, m.personId);
      return run;
    });
    options.node.on("turn.cancel", (m) => this.cancel(m.turnId));
    options.node.announce(INPUT_IMAGES);
    options.node.on("turn.image", (m) => {
      if (!this.images.keep(m))
        this.log.warn("a turn's picture is not what it says; not kept", { turnId: m.turnId });
    });
    options.node.announce(INPUT_FILES);
    const { mcp } = options;
    mcp.register("skills_list", async (_args, { turnId }) => {
      const list = await this.skillsOf(turnId)?.list();
      if (!list) return errorOutcome("This turn has no skills.", "refused");
      const lines = list.map(({ name, description, link, out }) => {
        const said = out ? `cannot be read: ${out}` : description || "(it does not say)";
        return `- ${name}${link ? " (a link)" : ""}: ${said}`;
      });
      return textOutcome(lines.join("\n") || "The operator's profile has no skills.");
    });
    mcp.register("skill_read", async ({ name, file }, { turnId }) => {
      const given = typeof file === "string" ? file : undefined;
      const got = await this.skillsOf(turnId)?.read(String(name), given);
      if (!got?.ok) return errorOutcome(got?.reason ?? "This turn has no skills.", "refused");
      const more = got.files.length ? `\n\nOther files of it:\n${got.files.join("\n")}` : "";
      return textOutcome(given ? got.text : `${got.text}${more}`);
    });
    options.node.on("turn.file", (m) => this.files.keep(m));
    options.node.on("turn.withdraw", (m) => this.withdraw(m));
    options.node.announce(TURN_WITHDRAW);
    options.node.count("turns", () => this.supervisor.count("turn"));
    options.node.holdTurns(() => [
      ...this.kept.unsure(this.unsureSince),
      ...[...this.running].filter(([, r]) => r.work && !r.lost).map(([turnId]) => turnId),
    ]);
    options.node.onDisconnect(() => this.disconnected());
    options.node.onWelcome(() => this.welcomed());
    options.cloudMemory?.marking(async (identity) => this.marksOf(identity));
  }

  /** Whether a turn may call this tool of the CLI's own servers now; what its agent reads when not. */
  private async mayCall(identity: ProcessIdentity, call: ConnectorCall): Promise<ConnectorAnswer> {
    const { agentId, taskId, turnId } = identity;
    const running = turnId ? this.running.get(turnId) : undefined;
    const { connectors } = running ?? {};
    const { now, use, cliProfile } = connectors ?? {};
    const own = this.options.connectors;
    const no = (reason: string): ConnectorAnswer => ({ allow: false, reason });
    if (running && turnId && !connectors && !running.cancelled && !running.lost) {
      const named = call.tool.slice(call.tool.indexOf("__", "mcp__".length) + 2);
      const known = running.servers?.of(call.tool, call.server);
      if (!deletes(named, call.args, known?.server.tools.get(known.tool)))
        return { ...no("The rules of the CLI decide."), byRules: true };
      this.log.info("connector call", { turnId, tool: named, deletes: true, allow: false });
      return no(
        `${named} did not run: what deletes needs the operator's yes, and this turn cannot ask for it. Say what you wanted to delete and why.`,
      );
    }
    if (!running || !agentId || !turnId || !now || !use || !own)
      return no("This turn may not use that server.");
    let found = now.of(call.tool, call.server);
    // One that connected since, or whose tools came late.
    if (!found?.server.tools.has(found.tool)) {
      await now.ask(3000);
      found = now.of(call.tool, call.server);
    }
    if (!found) return no(`${call.tool} did not run: the node could not tell whose tool it is.`);
    const { server, tool } = found;
    const hints = [...server.tools.values()];
    const marks = hints.some((hint) => hint.readOnly || hint.destructive);
    // One that deletes always asks, whatever the agent and the computer let it do.
    const erases = deletes(tool, call.args, server.tools.get(tool));
    const reads = !erases && readsOnly(tool, server.tools.get(tool), marks);
    const ended = () => running.cancelled || running.lost || this.running.get(turnId) !== running;
    const said = (allow: boolean, reason: string): ConnectorAnswer => {
      this.log.info("connector call", {
        turnId,
        agentId,
        server: server.name,
        tool,
        reads,
        ...(erases ? { deletes: erases } : {}),
        allow,
      });
      return { allow, reason };
    };
    if (ended()) return said(false, `${tool} did not run: this turn has ended.`);
    if (reads) return said(true, "It only reads.");
    if (identity.checkOnly) return said(false, `${tool} did not run: a status check only reads.`);
    const { ceiling } = await own.permissions.get();
    // What a document says may have asked for it: the person is there, and is asked.
    const free = use.level === "full" && use.writes === "free" && ceiling === "full";
    if (free && !erases && !running.files) return said(true, "The agent's level lets it write.");
    const permit = await own.permit({
      agentId,
      turnId,
      ...(taskId ? { taskId } : {}),
      server: server.name,
      tool,
      args: call.args,
      own: cliProfile ? { cliProfile } : {},
    });
    if (!permit.ok) return said(false, permit.message);
    return ended()
      ? said(false, `${tool} did not run: this turn has ended.`)
      : said(true, "The operator approved this call.");
  }

  /** Until the turn ends: its token goes with it, and a call may be in hand. */
  private skillsOf(turnId: string | undefined): ProfileSkills | undefined {
    const running = turnId ? this.running.get(turnId) : undefined;
    return running?.cancelled || running?.lost ? undefined : running?.skills;
  }

  /** Those that run; what waits to is the supervisor's to count. */
  get count(): number {
    return [...this.running.values()].filter((r) => r.work).length;
  }

  /** Sends a message; one that does not fit the protocol is dropped and logged, never thrown. */
  private send(message: NodeToCloud): boolean {
    try {
      return this.options.node.send(message);
    } catch (error) {
      this.log.warn("dropped a turn message the protocol refused", {
        type: message.type,
        error: (error as Error).message,
      });
      return false;
    }
  }

  /** Ends a turn: what is said of it from now on is how it ended. */
  private done(turnId: string, ...how: Told): TurnDone {
    this.ran.ended(turnId, how[0]);
    return this.tell(turnId, ...how);
  }

  /** Says how a turn ended; answers what was said. */
  private tell(turnId: string, ...[status, started, extra = {}]: Told): TurnDone {
    const durationMs = Math.max(0, Date.now() - started);
    this.log.info("turn ended", {
      turnId,
      status,
      durationMs,
      ...(extra.error ? { error: extra.error.code } : {}),
    });
    const said: TurnDone = {
      v: PROTOCOL_MAJOR,
      type: "turn.done",
      turnId,
      status,
      ...(extra.result !== undefined ? { result: extra.result } : {}),
      ...(extra.cliSessionId && cliToken.safeParse(extra.cliSessionId).success
        ? { cliSessionId: extra.cliSessionId }
        : {}),
      ...(extra.cliProfile ? { cliProfile: extra.cliProfile } : {}),
      ...(extra.restarted ? { restarted: extra.restarted } : {}),
      ...(extra.usage ? { usage: extra.usage } : {}),
      ...(extra.measured ? { measured: extra.measured } : {}),
      ...(extra.startId ? { startId: extra.startId } : {}),
      ...(extra.error
        ? { error: { code: extra.error.code, message: oneLine(extra.error.message) } }
        : {}),
      durationMs,
    };
    if (this.send(said)) return said;
    // The cloud still learns the turn ended, so the agent is not left waiting.
    const instead: TurnDone = {
      v: PROTOCOL_MAJOR,
      type: "turn.done",
      turnId,
      status: "error",
      error: {
        code: "node_error",
        message: "The turn ended with a result the node could not send.",
      },
      durationMs,
      ...(extra.startId ? { startId: extra.startId } : {}),
    };
    this.send(instead);
    return instead;
  }

  start(message: TurnStart): Promise<void> {
    return this.supervisor.answering(() => this.take(message));
  }

  private async take(message: TurnStart): Promise<void> {
    let started = Date.now();
    const { turnId, agent } = message;
    // Its end names this start, apart from an earlier start of the same turn.
    const by = message.id ? { startId: message.id } : {};
    // Sent again because the cloud did not hear how it ended.
    const ended = this.ran.get(turnId) && this.kept.repeat(turnId);
    if (ended) {
      this.send(ended);
      return;
    }
    // One whose CLI was never given the message runs now: its old end is not to be said over this.
    this.kept.drop(turnId);
    if (!ID.test(agent.id) || !ID.test(turnId)) {
      this.done(turnId, "error", started, {
        ...by,
        error: { code: "invalid_id", message: "Invalid agent or turn id." },
      });
      return;
    }
    const held = this.running.get(turnId);
    if (held && !held.lost && !held.cancelled) return;
    const before = this.ran.get(turnId);
    if (held || before) {
      // `held`: cancelled, or its connection dropped, and it is still being stopped.
      const error = before
        ? alreadyRan(held ? "stopped" : (before.end ?? "unknown"))
        : { code: "busy", message: "The node is still letting go of this turn." };
      this.tell(turnId, "error", started, { error, ...by });
      return;
    }
    // Checked here, on the computer it runs on, whichever computer the cloud checked it on.
    const link = scopeWithLink(agent.scope);
    if (link) {
      this.done(turnId, "error", started, {
        ...by,
        error: { code: OUTSIDE_SCOPE, message: outsideScope("its folders", link).reason },
      });
      return;
    }
    // A project outside the agent's scope gets none of its memory or profile.
    if (message.project && !projectRefInScope(agent.scope, message.project)) {
      this.done(turnId, "error", started, {
        ...by,
        error: {
          code: OUTSIDE_SCOPE,
          message: outsideScope(`project ${message.project.id}`).reason,
        },
      });
      return;
    }
    // Given up here, whether or not the turn runs: none waits past its start.
    const pictures = message.input.images
      ? this.images.take(turnId, message.input.images)
      : undefined;
    if (pictures && "missing" in pictures) {
      this.done(turnId, "error", started, {
        ...by,
        error: {
          code: "image_missing",
          message: `The picture ${pictures.missing} did not come, or is not the picture it says.`,
        },
      });
      return;
    }
    const files = message.input.files
      ? this.files.take(turnId, message.input.files)
      : { text: "", blocks: [] };
    if ("missing" in files) {
      this.done(turnId, "error", started, {
        ...by,
        error: {
          code: "file_missing",
          message: `The document ${files.missing} did not come whole, or is not what it says.`,
        },
      });
      return;
    }
    // Work an agent hands on is `operator` too, from that agent.
    if (message.input.files && !isOperators(message.input)) {
      this.done(turnId, "error", started, {
        ...by,
        error: {
          code: "file_unsupported",
          message: "Only the person's own message takes a document.",
        },
      });
      return;
    }
    if (files.blocks.length && !PDF_CLIS.includes(agent.cli)) {
      this.done(turnId, "error", started, {
        ...by,
        error: { code: "file_unsupported", message: `${agent.cli} does not take a PDF.` },
      });
      return;
    }
    const engine = this.engines.find(({ id }) => id === agent.cli);
    if (!engine) {
      this.done(turnId, "error", started, {
        ...by,
        error: {
          code: "cli_unsupported",
          message: `${agent.cli} is not supported on this node yet.`,
        },
      });
      return;
    }
    // The barrier between people holds Claude Code's folders and login, and no other CLI's.
    if (message.personId && engine.id !== "claude") {
      this.done(turnId, "error", started, {
        error: {
          code: "cli_unsupported",
          message: `${engine.name} does not run for a team's people on this node yet.`,
        },
      });
      return;
    }
    const missing = {
      error: { code: "cli_missing", message: engine.missing() },
    };
    if (!engine.installed()) {
      this.done(turnId, "error", started, { ...missing, ...by });
      return;
    }
    const bash = windows ? gitBash(this.options.env) : undefined;
    if (bash && "missing" in bash) {
      this.done(turnId, "error", started, {
        ...by,
        error: { code: "git_missing", message: bash.missing },
      });
      return;
    }
    const priority = turnPriority(message);
    const taken = this.heldBy(agent, priority, message.personId);
    if (taken) {
      this.done(turnId, "error", started, { error: { code: "busy", message: taken }, ...by });
      return;
    }

    const running: Running = {
      agentId: agent.id,
      ...(message.personId ? { personId: message.personId } : {}),
      priority,
      cancelled: false,
      timedOut: false,
      heardAt: started,
      openTools: new Set(),
      ...(message.input.files ? { files: true } : {}),
      ...(agent.cliSessionId ? { resume: agent.cliSessionId } : {}),
    };
    this.running.set(turnId, running);
    let hidden = new HiddenValues([]);
    let seq = 0;
    const told = new ToldTools((event) => {
      if (running.lost || running.cancelled) return;
      for (const each of hidden.event(event))
        this.send({
          v: PROTOCOL_MAJOR,
          type: "turn.event",
          turnId,
          seq: seq++,
          event: sized(each),
        });
    });
    running.told = told;
    const sendEvent = (full: TurnEvent) => {
      if (running.lost || running.cancelled) return;
      // Away, only whole texts are kept to send: pieces would push the rest out of the queue.
      if (full.kind === "text_delta" && !this.options.node.connection.online) return;
      // Only a cloud that keeps the memory knows the event, and tells the conversation again.
      if (full.kind === "compacted" && !this.options.node.cloudCan(MEMORY_CLOUD)) return;
      told.tell(full);
    };
    if (message.priority && message.priority !== priority)
      this.log.warn("the cloud asked for a higher priority than the turn's input has", {
        turnId,
        asked: message.priority,
        priority,
      });
    let toldItWaits = false;
    const tellItWaits = (waiting: Waiting) => {
      if (!toldItWaits) sendEvent({ kind: "queued", ...waiting });
      toldItWaits = true;
    };
    const ask: Ask = {
      kind: "turn",
      id: turnId,
      agentId: agent.id,
      priority,
      ...(message.personId ? { person: true } : {}),
      size: [...(pictures?.blocks ?? []), ...files.blocks].reduce(
        (sum, { source }) => sum + source.data.length,
        JSON.stringify(message).length + files.text.length,
      ),
      ...(this.options.node.cloudCan("queue")
        ? {
            onWait: (waiting) => {
              this.log.info("turn waits to start", {
                turnId,
                priority,
                ...this.supervisor.refusalFields(ask),
                ...waiting,
              });
              tellItWaits(waiting);
            },
            // Not for a person of a team: what rests is the owner's.
            makesPlace: () => priority === "operator" && !message.personId && this.givePlace(),
          }
        : {}),
    };
    const timing = new Timing();
    // Before it asks for a place: the compaction at rest may hold the only one. Only the owner's
    // conversations rest: a person's turn that names one is refused below, and stops nothing.
    const conversation = message.personId ? undefined : agent.cliSessionId;
    const rest = conversation ? this.resting.get(conversation) : undefined;
    let work: Work | undefined;
    if (rest?.holds() && priority === "operator" && ask.onWait)
      work = await this.takePlace(ask, rest, running);
    else {
      if (conversation) await this.afterRest(message, running, conversation, tellItWaits);
      const gone = running.cancelled || running.lost || running.passed || running.withdrawn;
      work = gone ? undefined : await this.supervisor.place(ask);
    }
    started = Date.now();
    // It may have waited: what it needs is looked for now.
    if (!work || running.withdrawn || !engine.installed()) {
      await work?.close();
      // Read only now: any of them may have come while that closed.
      const { lost, cancelled, passed, withdrawn } = running;
      this.running.delete(turnId);
      if (lost) return;
      if (withdrawn) {
        for (const tell of withdrawn) tell();
        return;
      }
      if (cancelled) {
        this.done(turnId, "cancelled", started, by);
        return;
      }
      if (work) {
        this.done(turnId, "error", started, { ...missing, ...by });
        return;
      }
      const error = passed
        ? { code: "limit", message: "The operator's own message to this agent goes first." }
        : this.supervisor.refusal(ask);
      this.log.warn("turn refused", {
        code: error.code,
        turnId,
        agentId: agent.id,
        ...(passed ? { reason: "operator_first" } : this.supervisor.refusalFields(ask)),
      });
      this.done(turnId, "error", started, { error, ...by });
      return;
    }
    running.work = work;
    running.heardAt = started;
    timing.placed();
    this.log.info("turn started", { turnId, agentId: agent.id });
    let prepared: PreparedMcp | undefined;
    let tooLong: Alarm | undefined;
    let quietFor: Alarm | undefined;
    // turn.done goes out last, once the agent is free for its next turn.
    let finish: Told | undefined;
    // Whether a CLI was given the message: from then on the turn never runs again.
    let given = false;
    let cliProfile: string | undefined;
    let atRest: (() => void) | undefined;
    try {
      // A server may repeat the key it was given: none of them leaves in what the turn tells.
      // Read only now, as a turn is known from its first moment, or its cancelling is lost.
      hidden = new HiddenValues(
        await (this.options.values?.() ?? this.options.secrets.values()).catch(() => []),
        await this.options.keys?.().catch(() => []),
      );
      const { personId } = message;
      if (personId && !this.options.people)
        throw new PeopleError("people_not_apart", "This node does not keep people apart.");
      const person = personId && (await this.options.people?.of(personId, agent.cliProfiles));
      if (person && agent.cliSessionId)
        await this.options.people?.checkConversation(
          agent.cliSessionId,
          personId,
          claudeConfigDir(this.options.env ?? process.env),
        );
      const login = person ? person.login : await engine.login(agent.cliProfiles);
      cliProfile = login.profile;
      const use = this.options.connectors && connectorsOf(message);
      if (use) running.connectors = { use, ...(cliProfile ? { cliProfile } : {}) };
      const dir = join(person ? person.place.agents : this.options.agentsDir, agent.id);
      const filesDir = person
        ? join(this.options.runDir, basename(person.dir), agent.id)
        : join(this.options.runDir, agent.id);
      const spawn = (cmd: string[], env: Record<string, string>) =>
        person
          ? work.spawn(person.wrap(cmd, dir, { read: [filesDir, ...(prepared?.startDir ?? [])] }), {
              cwd: person.dir,
              env,
            })
          : work.spawn(cmd, { cwd: dir, env });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await mkdir(filesDir, { recursive: true, mode: 0o700 });
      // The Assistant's reports and results need none of the CLI's own servers, which are for
      // what the operator asks of it.
      const profile =
        agent.type === "assistant" && message.input.source !== "operator" && !use
          ? { ...message.mcp, loadCliServers: false }
          : message.mcp;
      // One switch for both: what the CLI has of its own. Not the owner's for a team's person.
      const skills =
        engine.capabilities.ownServers &&
        profile.loadCliServers &&
        !personId &&
        // On since before it had the skills in it: not until the person said so.
        (await this.options.commands?.cliServersChoice()) === "on";
      if (skills)
        running.skills = new ProfileSkills(login.configDir, (real) =>
          this.options.node.allowList.refusesText(real),
        );
      const identity: ProcessIdentity = {
        category: agent.type,
        ...(skills ? { skills } : {}),
        accountId: this.options.accountId,
        agentId: agent.id,
        ...(personId ? { personId } : {}),
        turnId,
        began: message.input.source,
        ...(isOperators(message.input) ? { theirs: true } : {}),
        ...(message.input.source === "report" &&
        message.input.from?.kind === "operator" &&
        message.input.serviceKey
          ? { serviceKey: message.input.serviceKey }
          : {}),
        ...(message.input.files || message.input.images ? { files: true } : {}),
        ...(isStatusCheck(message.input) ? { checkOnly: true } : {}),
        ...(message.taskId ? { taskId: message.taskId } : {}),
        ...(message.project ? { projectId: message.project.id } : {}),
        ...(message.company ? { companyId: message.company.id } : {}),
        ...(agent.scope ? { scope: agent.scope } : {}),
        ...(message.workspace ? { workspaceId: message.workspace.id } : {}),
      };
      // What the cloud keeps comes with the turn: the node keeps no memory of its own.
      const block = message.memory;
      prepared = await prepareMcp({
        mcp: this.options.mcp,
        identity,
        profile,
        secretAddresses: engine.capabilities.secretAddresses,
        secrets: this.options.secrets,
        nodeId: this.options.nodeId,
        dir: filesDir,
        root: person ? dirname(filesDir) : this.options.runDir,
        systemPrompt: turnSystemPrompt(
          { ...message, connectors: use },
          {
            finds: engine.capabilities.turnTools.length > 0,
            searchesChat: this.options.node.cloudCan(CHAT_SEARCH),
            skills,
          },
        ),
        logger: this.log,
        apart: person !== undefined,
        ...(message.connections ? { connections: message.connections } : {}),
        ...(this.options.commands ? { commands: this.options.commands } : {}),
      });
      running.token = prepared.token;
      if (running.cancelled || running.lost) this.options.mcp.revoke(prepared.token);
      if (!prepared.promptPath) throw new Error("prepareMcp wrote no prompt file");
      const { configDir, env } = login;
      const conversations = new Conversations(
        // Beside a person's folders, where their processes do not see it, and gone with them.
        join(person ? person.dir : this.options.conversationsDir, `${agent.id}.json`),
      );
      let resume = agent.cliSessionId;
      let restarted: TurnRestart | undefined;
      // A conversation lives in the config dir it was made under: never resumed under another.
      if (resume) {
        const madeUnder = await conversations.configDirOf(resume).catch((error: Error) => {
          // Without the store the guard is off: a resume can still fail as not found below.
          this.log.warn("could not read the agent's conversations", { error: error.message });
          return undefined;
        });
        if (madeUnder !== undefined && madeUnder !== configDir) {
          this.log.warn(
            "the CLI conversation was made under another config dir: starting a new one",
            {
              turnId,
              agentId: agent.id,
            },
          );
          restarted = { reason: "config_dir_changed", previous: resume };
          resume = undefined;
        } else if (madeUnder === undefined && engine.capabilities.resumesAnywhere) {
          this.log.warn("the CLI conversation is not known as this agent's: starting a new one", {
            turnId,
            agentId: agent.id,
          });
          restarted = { reason: "not_found", previous: resume };
          resume = undefined;
        }
      }
      if (running.cancelled) return;
      if (running.lost) {
        this.log.warn("connection lost before the CLI started: not starting it", { turnId });
        return;
      }
      tooLong = this.clock.after(this.options.timeoutMs ?? 30 * 60_000, () => {
        running.timedOut = true;
        this.stop(running);
      });
      const quiet =
        message.limits?.stalledMinutes === undefined
          ? STALLED_MINUTES
          : message.limits.stalledMinutes;
      if (quiet !== null) {
        const limitMs = quiet * (this.options.minuteMs ?? 60_000);
        running.heardAt = Date.now();
        const look = () => {
          const left = running.heardAt + limitMs - Date.now();
          // A tool that runs long says nothing either; the turn's own limit covers that.
          if (running.openTools.size || left > 0) {
            quietFor = this.clock.after(Math.max(left, limitMs / 10), look);
            return;
          }
          running.stalled = quiet;
          this.log.warn("the CLI went quiet: ending the turn", { turnId, minutes: quiet });
          this.stop(running);
        };
        quietFor = this.clock.after(limitMs, look);
      }

      /**
       * What the CLI is told. The project's profile and memory others wrote reach
       * the turn as data in its input, never in the system prompt: what the
       * conversation was not told yet, or all of it to one that begins again or
       * was just compacted.
       */
      let renewed = false;
      /** How its CLI's own servers are, when it may use them. */
      let ready = "";
      // What was said on another CLI: never to a conversation that was to go on, even when it is gone.
      const carried = agent.cliSessionId ? undefined : message.carried;
      const userOf = (resumeId: string | undefined) => {
        const told = block
          ? renewed || (!resumeId && agent.cliSessionId)
            ? (block.whole ?? block.fresh)
            : block.fresh
          : undefined;
        return [
          turnInput(message.input),
          files.text,
          // Project knowledge, read like project memory: by technical turns of the project only.
          message.projectProfile && message.project && message.agent.type === "technical"
            ? profileBlock(message.projectProfile)
            : "",
          told ? markData(told, "devpit:memory") : "",
          ready ? markData(ready, "devpit:connectors") : "",
          carried && !resumeId ? markData(carried.text, "devpit:earlier") : "",
        ]
          .filter(Boolean)
          .join("\n\n");
      };
      // Text deltas arrive many per second: join them and send at most one per
      // DELTA_FLUSH_MS, so a long answer cannot flood the cloud's queue.
      let delta = "";
      let deltaTimer: ReturnType<typeof setTimeout> | undefined;
      const flushDelta = () => {
        if (deltaTimer) clearTimeout(deltaTimer);
        deltaTimer = undefined;
        if (delta) sendEvent({ kind: "text_delta", text: delta });
        delta = "";
      };
      const promptPath = prepared.promptPath;
      const { configPath, own, servers } = prepared;
      const off = message.mcp.cliServersOff ?? [];
      const last = own && login.cliServers?.last?.();
      const program = this.options.connectors?.hookCommand;
      // In every turn that has them: what deletes is held back also where nobody is there to ask.
      const hooks = own && program && connectorHooks(program, configPath, servers);
      // Known before the CLI starts; `straysIn` finds the rest once it says what it has.
      const without = new Set(own ? leftOut(off, servers, last) : []);
      await own?.leaveOut([...without], hooks);
      /** Without the CLI's own servers: none was asked for, or they could not be told apart. */
      let strict = !own;
      // Nobody is there to ask in a turn: the Assistant reads elsewhere what they allowed before.
      const reads =
        agent.type === "assistant" && message.input.source !== "nanobot" && this.options.mcpReads
          ? unaskedTools(this.options.mcpReads.path).filter((tool) => mayReadUnasked(tool, [tool]))
          : [];
      const sources = (await this.options.sources?.get()) ?? "user";
      // The CLI conversation ids this turn's runs reported, whatever their end.
      const seen: string[] = [];
      const markOutside = (...ids: string[]) =>
        this.outside.mark(ids).catch((error: Error) =>
          this.log.warn("could not write down what a conversation read", {
            error: error.message,
          }),
        );
      /** Not to be repeated in the log: what came from outside, or from an agent that may quote it. */
      const unlogged = () => running.outside !== false || !isOperators(message.input);
      /** One start of the CLI: resuming `resumeId` when given. `strays` came up, so it was told nothing. */
      const startOnce = async (resumeId: string | undefined) => {
        // A conversation that begins here read nothing yet; one resumed, what its file says.
        running.outside =
          message.input.source === "nanobot" || message.input.files
            ? true
            : resumeId
              ? await engine.readOutside(configDir, resumeId, person !== undefined)
              : carried !== undefined && carried.outside !== false;
        // The file may lag behind what its process did.
        if (resumeId && running.outside === false)
          running.outside = await this.outside.of(resumeId);
        if (resumeId && running.outside) await markOutside(resumeId);
        const halted = () => running.cancelled || running.lost || running.timedOut;
        // Before its CLI starts: one that cannot be written down starts nothing.
        if (!halted() && !(await this.ran.began(turnId)) && !halted()) throw new NotRecorded();
        timing.spawning();
        const proc = await engine.open(
          {
            kind: "turn",
            env,
            configPath,
            promptPath,
            strict,
            sources,
            servers,
            reads,
            ownServers: own !== undefined,
            home: dir,
            quiet: unlogged,
            ...(own && !strict ? { settingsPath: own.settingsPath } : {}),
            ...(agent.model ? { model: agent.model } : {}),
            ...(resumeId ? { resume: resumeId } : {}),
          },
          spawn,
          {
            keepErrors: true,
            heard: () => {
              running.heardAt = Date.now();
            },
          },
        );
        running.heardAt = Date.now();
        running.openTools.clear();
        const asked = proc.servers;
        let strays: string[] = [];
        const open = async () => {
          // It answers before it is told anything, so what it must do without never saw the turn.
          if (
            asked &&
            !halted() &&
            (await asked.settle(this.options.serversMs ?? SERVERS_MS, use ? SETTLE_MS : 0)) &&
            !halted()
          ) {
            const names = asked.servers.map((s) => s.name);
            strays = straysIn(names, { off, given: servers, last });
            if (strays.length) {
              await proc.hangUp();
              const ends = setTimeout(() => proc.kill(), ENDS_MS);
              void proc.exited.then(() => clearTimeout(ends));
              return;
            }
            if (use) ready = connectorsSaid(asked.servers, servers, [...without]);
          }
          // Stopped while it started: nothing had its processes to end yet.
          if (halted()) this.end(running);
          else {
            if (asked && running.connectors) running.connectors.now = asked;
            running.servers = asked;
            given = true;
            proc.say(userOf(resumeId), [...(pictures?.blocks ?? []), ...files.blocks]);
          }
          // Left open, it can be asked again about a server that comes late.
          if (halted() || !asked || !use) await proc.hangUp();
        };
        const opened = open().catch((error: Error) =>
          this.log.warn("could not write to the CLI", { turnId, error: error.message }),
        );
        if (!asked) await opened;
        let result: StreamResult | undefined;
        // Whether the run streamed anything: one that did was found, whatever it claims after.
        let streamed = false;
        // Whether it called a tool: what it did then may not be done twice.
        let used = false;
        let stopped: StreamResult | undefined;
        for await (const item of proc.items) {
          timing.hear(item);
          if (item.kind === "event") streamed = true;
          if (item.kind === "event" && item.event.kind === "tool_use") {
            used = true;
            running.openTools.add(item.event.toolUseId);
            if (readsOutside(item.event.name, item.event.input)) running.outside = true;
          }
          if (item.kind === "event" && item.event.kind === "tool_result")
            running.openTools.delete(item.event.toolUseId);
          if (item.kind === "event" && item.event.kind === "text_delta") {
            if (delta.length + item.event.text.length > MAX_DELTA) flushDelta();
            delta += item.event.text;
            deltaTimer ??= setTimeout(flushDelta, DELTA_FLUSH_MS);
          } else if (item.kind === "event") {
            flushDelta();
            if (item.event.kind === "init") {
              seen.push(item.event.cliSessionId);
              if (running.outside) await markOutside(item.event.cliSessionId);
            }
            sendEvent(item.event);
          } else if (item.kind === "result") {
            // A turn the node stopped stays stopped, whatever the CLI reports after.
            if (!stopped) result = item.result;
            if (asked) await proc.hangUp();
            // Offered on this computer's page, for the operator to let it from then on.
            if (agent.type === "assistant")
              for (const tool of new Set(item.result.denied))
                this.options.mcpReads?.noteAsked(tool);
          } else if (item.kind === "setup") {
            // The node's rule rests on these flags: a CLI that ignored them is stopped.
            const builtIn = item.tools?.filter(
              (t) => !engine.capabilities.turnTools.includes(t) && !t.startsWith("mcp__"),
            ) ?? ["(unreported)"];
            if (builtIn.length || item.permissionMode !== "dontAsk") {
              this.log.error("the CLI started with built-in tools or another permission mode", {
                turnId,
                tools: builtIn.slice(0, 10).join(","),
                permissionMode: item.permissionMode ?? "(unreported)",
              });
              stopped = result = {
                ok: false,
                errorCode: "cli_not_isolated",
                errorMessage:
                  "The CLI started with built-in tools or another permission mode, so the node stopped it.",
              };
              this.stop(running);
            }
          } else if (item.kind === "mcp") {
            const names = item.servers.map((s) => s.name);
            const foreign = strict
              ? names.filter((name) => !servers.includes(name))
              : straysIn(names, { off, given: servers, last });
            if (foreign.length) {
              this.log.error("the CLI started an MCP server it was to do without", {
                turnId,
                servers: foreign.length,
              });
              stopped = result = {
                ok: false,
                errorCode: "cli_extra_mcp",
                errorMessage:
                  "The CLI started an MCP server this agent does without, so the node stopped it. Try again.",
              };
              this.stop(running);
              continue;
            }
            const devpit = item.servers.find((s) => s.name === "devpit");
            if (!devpit || devpit.status === "failed") {
              this.log.error("the CLI did not connect to the devpit MCP", {
                turnId,
                status: devpit?.status ?? "absent",
              });
              stopped = result = {
                ok: false,
                errorCode: "cli_no_devpit_mcp",
                errorMessage: "The CLI could not connect to the devpit Agents MCP.",
              };
              this.stop(running);
            }
          }
        }
        flushDelta();
        asked?.close();
        await opened;
        const code = await proc.exited;
        const tail = (await proc.errors()).slice(-2000);
        // Every id the cloud may store from this run, except one the CLI could not find.
        if (result?.cliSessionId && !result.conversationMissing) seen.push(result.cliSessionId);
        if (running.outside) await markOutside(...seen);
        return { code, tail, result, stopped, streamed, used, strays };
      };
      /** One run of the CLI, started again while it brings a server it must do without. */
      const attempt = async (resumeId: string | undefined) => {
        for (let starts = 1; ; starts++) {
          const run = await startOnce(resumeId);
          if (!run.strays.length) return run;
          for (const name of run.strays) without.add(name);
          this.log.warn("the CLI has MCP servers this turn does without: starting it again", {
            turnId,
            servers: run.strays.length,
          });
          strict = starts >= MAX_STARTS;
          if (strict) ready = "None in this turn: they could not be told apart from others.";
          await own?.leaveOut([...without], hooks);
        }
      };
      if (resume && !running.cancelled && !running.lost) {
        // It says nothing for as long as it takes: the CLI is not stuck.
        running.openTools.add(COMPACTING);
        renewed = await engine.refresh(
          {
            id: resume,
            configDir,
            env,
            sources,
            model: agent.model,
            apart: person !== undefined,
            offered: this.options.mcp.offered(identity),
            waited: true,
            stopped: () => running.cancelled || running.lost === true || running.timedOut,
            tried: (why, ms) => timing.compacting(ms, why),
            limit: message.input.source === "operator" ? LONG_FOR_OPERATOR : LONG,
          },
          async (cmd, env) => {
            // The first the cloud hears of this turn, which until then it does not cut short for
            // what the operator writes. Not of their own message: cut short, that one does not
            // come back, and its CLI was not given it yet. Told also while the connection is away.
            if (!isOperators(message.input)) told.tell({ kind: "text_delta", text: "" });
            const proc = await spawn(cmd, env);
            if (running.cancelled || running.lost || running.timedOut) this.end(running);
            return proc;
          },
        );
        running.openTools.delete(COMPACTING);
        running.heardAt = Date.now();
        // The cloud tells it again, from now on, what it was told before.
        if (renewed) sendEvent({ kind: "compacted", trigger: "manual" });
        if (running.cancelled || running.lost) return;
      }
      let run = await attempt(resume);
      // Gone from this config dir (the node moved to another, or it was removed): begin again, once.
      if (
        resume &&
        run.result?.conversationMissing &&
        !run.streamed &&
        !run.stopped &&
        !running.cancelled &&
        !running.timedOut &&
        running.stalled === undefined &&
        !running.lost
      ) {
        this.log.warn("the CLI conversation was not found: starting a new one", {
          turnId,
          agentId: agent.id,
        });
        restarted = { reason: "not_found", previous: resume };
        run = await attempt(undefined);
      }
      // The network was gone and nothing was done: again, once, when it is back.
      if (
        run.result?.unreachable &&
        !run.used &&
        !run.stopped &&
        running.stalled === undefined &&
        (await this.networkBack(running))
      ) {
        this.log.warn("the CLI could not reach its API: running the turn again", {
          turnId,
          agentId: agent.id,
        });
        run = await attempt(restarted ? undefined : resume);
      }
      const { code, tail, result } = run;
      await conversations.remember(seen, configDir).catch((error: Error) => {
        this.log.warn("could not record the agent's conversation", { error: error.message });
      });
      if (running.timedOut) {
        finish = [
          "error",
          started,
          {
            restarted,
            error: { code: "timeout", message: "The turn took too long and was stopped." },
          },
        ];
      } else if (running.stalled !== undefined) {
        const minutes = running.stalled;
        finish = [
          "error",
          started,
          {
            restarted,
            error: {
              code: "stalled",
              message: `The turn's CLI said nothing for ${minutes} minutes and was ended.`,
            },
          },
        ];
      } else if (result?.ok && code === 0) {
        finish = ["ok", started, { ...result, restarted }];
        const conversation = seen.at(-1);
        if (conversation && !person && !identity.checkOnly)
          atRest = () =>
            this.rest(turnId, agent.id, conversation, async (place, stopped) => {
              await engine.refresh(
                {
                  ...{ id: conversation, configDir, env, sources, model: agent.model },
                  stopped,
                  offered: this.options.mcp.offered(identity),
                  limit:
                    this.options.longAtRest ??
                    (agent.type === "assistant" ? LONG_AT_REST_ASSISTANT : LONG_AT_REST),
                },
                async (cmd, env) => {
                  // Stopped before there was a process to end: none starts, or it ends here.
                  if (stopped()) throw new Error("stopped before it began");
                  const proc = await place.spawn(cmd, { cwd: dir, env });
                  if (stopped()) void place.stop();
                  return proc;
                },
              );
            });
      } else {
        if (tail && !running.cancelled && !unlogged())
          this.log.debug("CLI stderr", { turnId, tail });
        const refused =
          result?.noLogin && !running.cancelled && !running.lost
            ? await engine.refused(env)
            : undefined;
        finish = [
          "error",
          started,
          {
            ...result,
            result: result?.ok ? undefined : result?.result,
            restarted,
            error: refused ?? {
              // One the node stopped says why by its own code; any other failure is the CLI's.
              code: result?.errorCode ?? "cli_error",
              message: result?.errorMessage ?? `The CLI exited with code ${code}.`,
            },
          },
        ];
      }
    } catch (error) {
      const known =
        error instanceof CliMissing ||
        error instanceof CliLoginMissing ||
        error instanceof ModelUnknown ||
        error instanceof ModelMissing ||
        error instanceof McpConfigError ||
        error instanceof NotRecorded ||
        error instanceof PeopleError ||
        error instanceof ProfileUnavailable;
      const code = known ? error.code : "node_error";
      const text = known ? error.message : "The node could not start the turn.";
      if (!known) this.log.error("turn failed", { turnId, error: (error as Error).message });
      finish = ["error", started, { error: { code, message: text } }];
    } finally {
      tooLong?.cancel();
      quietFor?.cancel();
      told.end();
      timing.tell(this.log, { turnId, of: agent.type });
      const { inputTokens: _in, outputTokens: _out, ...measured } = timing.measured() ?? {};
      const spent = "totalMs" in measured ? { measured } : {};
      // Neither its CLI nor a program that one started runs on, nor is its agent
      // free before they ended (two CLIs would resume one session).
      await work.close();
      // The config holds resolved secrets: it lives only as long as the turn.
      await prepared?.dispose().catch(() => {});
      const lost = running.lost;
      this.running.delete(turnId);
      if (!given) this.ran.forget(turnId);
      else if (lost) this.ran.ended(turnId, "stopped");
      // A cancellation during cleanup still wins over a late answer. Keep only metadata.
      if (!lost && running.cancelled) {
        const { cliSessionId, usage, restarted } = finish?.[2] ?? {};
        // Not kept: who cancelled it knows, and may send it again if it never started.
        this.done(turnId, "cancelled", started, {
          cliSessionId,
          usage,
          restarted,
          cliProfile,
          ...spent,
          ...by,
        });
      } else if (!lost && finish) {
        const [status, since, { result, error, ...rest } = {}] = finish;
        const extra = {
          ...rest,
          ...(result === undefined ? {} : { result: sizedResult(hidden.hide(result)) }),
          ...(error
            ? { error: { ...error, message: sizedError(hidden.hide(error.message)) } }
            : {}),
        };
        this.kept.add(this.done(turnId, status, since, { ...extra, cliProfile, ...spent, ...by }));
        atRest?.();
      }
    }
  }

  /**
   * Has a turn begin once its conversation is not being compacted at rest. The operator's message
   * stops that; any other turn waits until it is over, as stopped it would begin anew. The cloud
   * hears that it waits, so that the operator's message still goes before it.
   */
  private async afterRest(
    { turnId, input }: TurnStart,
    running: Running,
    conversation: string,
    tell: (waiting: Waiting) => void,
  ): Promise<void> {
    const rest = this.resting.get(conversation);
    const over = rest?.over();
    // To a cloud that keeps no turn waiting, the operator's message would wait behind this one.
    if (!over || isOperators(input) || !this.options.node.cloudCan("queue")) {
      await rest?.stop();
      return;
    }
    this.log.info("turn waits for its conversation to be compacted", { turnId, conversation });
    tell({ reason: "limit", ahead: 0 });
    const { promise, resolve } = Promise.withResolvers<void>();
    running.letGo = resolve;
    await Promise.race([over, promise]);
    running.letGo = undefined;
  }

  /**
   * Stops the compaction at rest of the conversation the operator's message goes to, and gives the
   * message its place: it waits for one from before the stop, or what waited longer would take it.
   */
  private async takePlace(ask: Ask, rest: Rest, running: Running): Promise<Work | undefined> {
    ask.first = true;
    const placed = this.supervisor.place(ask);
    // Two CLIs would write one conversation: it starts only once the compaction is gone.
    await rest.stop();
    const work = await placed;
    if (!work || !(running.cancelled || running.lost)) return work;
    await work.close();
    return undefined;
  }

  /**
   * Stops a compaction at rest, whosever it is, for the operator's message that waits for a place:
   * the one that began last, which has the least to lose. The place goes to that message, though
   * a message of a person of a team waited before it.
   */
  private givePlace(): boolean {
    const rest = [...this.resting.values()].findLast((one) => one.holds());
    if (!rest) return false;
    this.log.info("a compaction at rest gives its place to the operator's message");
    void rest.stop();
    return true;
  }

  /** Has a turn that waits to start wait no more; false when it does not wait. */
  private leave(turnId: string, { letGo }: Running): boolean {
    letGo?.();
    return this.supervisor.leave("turn", turnId) || letGo !== undefined;
  }

  /**
   * Compacts a conversation once its agent rested a while. The operator's message stops that, and
   * where there is no room to spare it is not done: the next turn sees to one that is far too long.
   */
  private rest(
    turnId: string,
    agentId: string,
    conversation: string,
    compact: (place: Work, stopped: () => boolean) => Promise<void>,
  ): void {
    if (!this.options.toolRefresh) return;
    let stopped = false;
    let place: Work | undefined;
    let over: Promise<void> | undefined;
    const run = async () => {
      try {
        const id = `rest-${turnId}`;
        const ask: Ask = { kind: "turn", id, agentId, priority: "background", size: 0 };
        place = await this.supervisor.place(ask);
        if (place && !stopped) await compact(place, () => stopped);
      } catch (error) {
        if (!stopped)
          this.log.warn("could not compact a conversation at rest", {
            conversation,
            error: (error as Error).message,
          });
      } finally {
        await place?.close();
        if (this.resting.get(conversation) === rest) this.resting.delete(conversation);
      }
    };
    const alarm = this.clock.after(this.options.restsMs ?? RESTS_MS, () => {
      over = run();
    });
    const stop = async () => {
      stopped = true;
      alarm.cancel();
      // One that began is known until it is gone: whoever comes meanwhile waits for that too.
      if (!over && this.resting.get(conversation) === rest) this.resting.delete(conversation);
      await place?.stop();
      await over;
    };
    const rest: Rest = {
      stop,
      over: () => over,
      holds: () => place !== undefined && !stopped,
    };
    void this.resting.get(conversation)?.stop();
    this.resting.set(conversation, rest);
  }

  /**
   * Why an agent cannot take another turn now; undefined when it can. One that
   * only waits to start gives way to the operator: other agents' messages must
   * not keep them from an agent that runs nothing.
   */
  private heldBy(
    agent: TurnStart["agent"],
    priority: WorkPriority,
    personId: string | undefined,
  ): string | undefined {
    for (const [turnId, other] of this.running) {
      // For another person it runs in other folders, with another conversation: neither holds the
      // other back nor goes before it. One that names another's conversation is refused later.
      if (other.personId !== personId) continue;
      const same = other.agentId === agent.id;
      // Two CLIs resuming one CLI session at once would interleave its history.
      if (!same && !(agent.cliSessionId && other.resume === agent.cliSessionId)) continue;
      // Cancelled before it had a CLI, it only has its end left to say.
      if (!other.work && (other.cancelled || other.lost || other.withdrawn)) continue;
      const passes = priority === "operator" && other.priority !== "operator";
      if (!passes || !this.leave(turnId, other))
        return same ? "This agent is already in a turn." : "This CLI session is already in a turn.";
      other.passed = true;
      this.log.info("a turn that waited gives way to the operator's", { turnId });
    }
    return undefined;
  }

  /** Waits for the node's own link, the sign that the network is back; false when the turn ended. */
  private async networkBack(running: Running): Promise<boolean> {
    const halted = () => running.cancelled || running.lost || running.timedOut;
    const until = Date.now() + NETWORK_BACK_MS;
    do {
      // It waits; its CLI is not stuck.
      running.heardAt = Date.now();
      await Bun.sleep(this.options.networkMs ?? 5_000);
    } while (!halted() && !this.options.node.connection.online && Date.now() < until);
    return !halted() && this.options.node.connection.online;
  }

  cancel(turnId: string): void {
    this.files.forget(turnId);
    const running = this.running.get(turnId);
    if (!running) return;
    running.cancelled = true;
    this.leave(turnId, running);
    this.stop(running);
  }

  /** Takes back a turn that waits to start; one that has its place is left as it is. */
  private withdraw({ turnId, id }: TurnWithdraw): void {
    const tell = (status: TurnWithdrawn["status"]) =>
      this.send({
        v: PROTOCOL_MAJOR,
        type: "turn.withdrawn",
        ...(id ? { re: id } : {}),
        turnId,
        status,
      });
    this.files.forget(turnId);
    const running = this.running.get(turnId);
    if (!running || running.lost) tell("unknown");
    // One cancelled before ends as cancelled.
    else if (running.work || running.cancelled) tell("started");
    else {
      if (!running.withdrawn) this.log.info("a turn that waited is taken back", { turnId });
      running.withdrawn = [...(running.withdrawn ?? []), () => void tell("withdrawn")];
      this.leave(turnId, running);
    }
  }

  /**
   * A turn goes on without its connection while the cloud waits for it. One that has no place
   * yet is let go: the cloud sends it again; so is one being cancelled, whose end would come
   * after it was sent again. To a cloud that does not wait, or with no
   * connection to come back, every turn is lost.
   */
  private disconnected(): void {
    // Their turns did not start: the cloud sends both again.
    this.files.clear();
    const { node } = this.options;
    if (!node.cloudCan(TURN_KEEP) || node.connection.current.kind !== "offline") {
      this.lose();
      return;
    }
    this.lose((running) => !running.work || running.cancelled === true);
    if (this.running.size)
      this.log.info("connection lost: turns go on without it", { turns: this.count });
    this.unsureSince = node.connection.unsureSince;
    this.away?.cancel();
    this.away = this.clock.after(this.options.keptMs ?? TURN_KEPT_SEC * 1000, () =>
      this.awayTooLong(),
    );
  }

  private awayTooLong(): void {
    if (this.options.node.connection.current.kind !== "connecting") {
      this.lose();
      return;
    }
    // Its hello may have just named them: the cloud would wait for turns that are gone.
    this.away = this.clock.after(BACK_MS, () => this.awayTooLong());
  }

  /** Back: says again how the last turns ended, which the cloud takes once. */
  private welcomed(): void {
    this.away?.cancel();
    this.away = undefined;
    if (this.options.node.cloudCan(TURN_KEEP)) {
      for (const ended of this.kept.again(this.unsureSince)) this.send(ended);
      return;
    }
    // Another cloud than the one that was to wait: it has failed them.
    this.lose();
    this.kept.clear();
  }

  private lose(which: (running: Running) => boolean = () => true): void {
    for (const [turnId, running] of this.running) {
      if (running.lost || !which(running)) continue;
      this.log.warn("connection lost: stopping a turn", { turnId, waiting: !running.work });
      running.lost = true;
      this.leave(turnId, running);
      this.stop(running);
    }
  }

  /** Ends a turn's access at once (its token), then its CLI. */
  private stop(running: Running): void {
    if (running.token) this.options.mcp.revoke(running.token);
    this.end(running);
  }

  /** Ends every turn of a person who left; nothing of them runs when this settles. */
  async endPerson(personId: string): Promise<void> {
    for (const [turnId, running] of this.running)
      if (running.personId === personId) this.cancel(turnId);
    const theirs = [...this.starts].flatMap(([run, of]) => (of === personId ? [run] : []));
    await Promise.allSettled(theirs);
    const folder = this.options.people?.folderOf(personId);
    if (folder)
      await rm(join(this.options.runDir, basename(folder)), { recursive: true, force: true });
  }

  /** Ends every turn; their CLIs and all they started are gone when this settles. */
  async stopAll(): Promise<void> {
    this.away?.cancel();
    this.images.clear();
    this.files.clear();
    const all = [...this.running];
    for (const [turnId, running] of all) {
      running.cancelled = true;
      this.leave(turnId, running);
      this.stop(running);
    }
    await Promise.all([
      ...all.map(([, running]) => running.work?.stop()),
      ...[...this.resting.values()].map((rest) => rest.stop()),
    ]);
  }

  /** Ends the turn's CLI and everything it started: asked first, then made to. */
  private end(running: Running): void {
    running.work?.stop().catch((error: Error) => {
      this.log.warn("could not end a turn's processes", { error: error.message });
    });
  }
}
