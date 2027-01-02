import { z } from "zod";
import {
  MAX_TURN_FILES,
  MAX_TURN_FILES_BYTES,
  MAX_TURN_IMAGES,
  turnFileRef,
  turnImageRef,
} from "./chat-files.ts";
import { carried, engineInfo } from "./engines.ts";
import {
  absolutePath,
  assistantLevel,
  cliProfileName,
  cliProfiles,
  cliServerName,
  cliToken,
  entityId,
  instant,
  jsonValue,
  label,
  message,
  messageId,
  modelName,
  permissionLevel,
  typedText,
  webUrl,
} from "./envelope.ts";
import { nodeArch, nodeOs } from "./handshake.ts";
import { DEVPIT_MCP_NAME, projectProfileOnWire, toolCategory } from "./mcp.ts";
import { memoryBlock, memoryCaller } from "./memory.ts";
import { nanobotOperation } from "./nanobot-policy.ts";

/** Text that came from a person, a screen, a transcript or another process: data, never an instruction. */
const text = (max: number) => z.string().max(max);
/** One line of peer-written text with at least one character. */
const name = (max: number) => label(max).pipe(z.string().min(1));
/* ----------------------------------------------------------------- settings */

export const cliName = z.enum(["claude", "codex", "opencode"]);

export const cliInfo = z.object({
  name: cliName,
  installed: z.boolean(),
  path: absolutePath.optional(),
  version: label(64).optional(),
  /** From the CLI's own status command; nothing else from it leaves the node. */
  loggedIn: z.boolean().optional(),
  /** Since 1.2. */
  engine: engineInfo.optional(),
});

/** Since 1.2: a profile of a CLI, with a login of its own: never its folder or its account. */
export const cliProfile = z.object({
  cli: cliName,
  name: cliProfileName,
  loggedIn: z.boolean().optional(),
});
export type CliProfile = z.infer<typeof cliProfile>;

export const tmuxInfo = z.object({
  installed: z.boolean(),
  version: label(64).optional(),
});

export const limits = z.object({
  maxSessions: z.number().int().min(1).max(64),
  maxTurns: z.number().int().min(1).max(64),
  /** Since 1.2: NanoBots at once. */
  maxExtractions: z.number().int().min(1).max(8).optional(),
});

/** One thing the node needs on its computer, as `devpit-node doctor` finds it. */
export const nodeCheck = z.object({
  /** `git`, `service`, `boot`, `memory`; others may come. */
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  ok: z.boolean(),
  /** The node does not work without it; otherwise it only warns. */
  required: z.boolean(),
  detail: label(200).optional(),
  /** What fixes it there, to show and copy: never run from the cloud. */
  fix: label(300).optional(),
});
export type NodeCheck = z.infer<typeof nodeCheck>;

export const nodeSettings = z.object({
  name: name(64),
  networkMode: z.enum(["relay", "direct"]),
  os: nodeOs,
  arch: nodeArch,
  nodeVersion: label(64),
  clis: z.array(cliInfo).max(8),
  tmux: tmuxInfo,
  /** Read-only on the web: set on the node itself in the MVP. */
  allowList: z.object({
    folders: z.array(absolutePath).max(256),
    signed: z.boolean(),
    /**
     * Since 1.2: `list`, sessions open in `folders` alone; `auto`, in the common
     * folders inside them too, and the node refuses the others. None is `list`.
     */
    mode: z.enum(["auto", "list"]).optional(),
    /**
     * Since 1.2, with `auto`: any folder of the computer opens, hidden ones and other
     * disks too, but the home itself, the node's own and those known to keep keys or logins.
     */
    free: z.boolean().optional(),
  }),
  /**
   * The ones that apply now. Since 1.2 `ceiling` is the most this computer
   * takes, set on the node only: the web may choose less, never more.
   */
  limits: limits.extend({ ceiling: limits.optional() }),
  /** Since 1.2: whether the web may type into live terminals; set on the node only. */
  terminalInput: z.boolean().optional(),
  /** Since 1.2: the levels sessions run at by default and at most; set on the node only. */
  permissions: z.object({ default: permissionLevel, ceiling: permissionLevel }).optional(),
  /** Since 1.2: whether the Assistant may answer permission prompts; set on the node only. */
  assistantAnswers: z.boolean().optional(),
  /** Since 1.2: how far it may approve them; set on the node only. */
  assistantLevel: assistantLevel.optional(),
  /** Since 1.2: the CLI profiles named on the node, beside its `default`; set on the node only. */
  cliProfiles: z.array(cliProfile).max(16).optional(),
  /** Public names and content revisions only. The web cannot change this catalog. */
  nanobotOperations: z.array(nanobotOperation).max(64).optional(),
  /** Since 1.2: what the node checked of its computer beyond the CLIs, tmux and folders. */
  checks: z.array(nodeCheck).max(16).optional(),
});

/** Node → cloud: the node's settings, on connect and on every change. */
export const settingsState = message("settings.state", {
  version: z.number().int().min(0),
  settings: nodeSettings,
});

/**
 * Since 1.2: what a turn or session is started for, which orders the node's
 * queue when it is full: something the operator asked for, something agents
 * do, a schedule, or a NanoBot's work.
 */
export const workPriority = z.enum(["operator", "agent", "schedule", "background"]);
export type WorkPriority = z.infer<typeof workPriority>;

/**
 * Since 1.2: why something waits to start (as many run as may, the computer is
 * short of memory; `load`, busy processors, comes only from nodes up to 0.8.8)
 * and how many are before it.
 */
const queued = {
  reason: z.enum(["limit", "memory", "load"]),
  ahead: z.number().int().min(0).max(1000),
};

/* --------------------------------------------------------------- MCP config */

/** A profile server's name: never the devpit Agents MCP's reserved name. */
// Claude Code names a tool mcp__<server>__<tool>: a name never starts with the
// devpit Agents MCP's, and its separators never lead, trail or double up.
const serverName = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/)
  .refine((n) => !n.toLowerCase().startsWith(DEVPIT_MCP_NAME), { message: "reserved name" });

/** What a connections server's name starts with: never a profile server's. */
export const CONNECTIONS_NAME = "composio";
const ofConnections = (name: string) => name.toLowerCase().startsWith(CONNECTIONS_NAME);
/**
 * A connections server's own name: letters and digits alone. Claude Code writes
 * any other character of a server's name as `_` in its tools' names, so no other
 * server of the operator's comes to have the very same tools' names.
 */
const connectionName = z
  .string()
  .max(64)
  .regex(new RegExp(`^${CONNECTIONS_NAME}[a-z0-9]*$`));
/** Nothing in it but where the server is: the token goes apart. */
const plainUrl = webUrl.refine((url) => !/[?#]/.test(url), { message: "no query or fragment" });
const profileServerName = serverName.refine((n) => !ofConnections(n), {
  message: "reserved name",
});

/** Variables that load code, redirect traffic or change what a program trusts: never set by a profile. */
const UNSAFE_ENV = new RegExp(
  `^(?:${[
    // Families that load code, pick a package index or change trust; single names where a
    // family would also catch harmless ones (Go, Java).
    "LD_.*",
    "DYLD_.*",
    "NODE_(?!ENV$).*",
    "PYTHON(?!UNBUFFERED$|IOENCODING$|DONTWRITEBYTECODE$).*",
    "PIP_.*",
    "UV_.*",
    "BUN_.*",
    "YARN_.*",
    "NPM_CONFIG_.*",
    "GEM_.*",
    "BUNDLE_.*",
    "RUBY.*",
    "PERL.*",
    "DOCKER_.*",
    "OPENSSL_.*",
    "GIT_.*",
    "GO(?:FLAGS|PROXY|PRIVATE|NOPROXY|NOSUMDB|SUMDB|TOOLCHAIN|ENV)",
    "CARGO_.*",
    "RUSTC.*",
    "(?:_?JAVA|JDK_JAVA)_(?:TOOL_)?OPTIONS",
    "CLASSPATH",
    "GCONV_PATH",
    "SSL_CERT_(?:FILE|DIR)",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "(?:HTTPS?|ALL|NO|FTP)_PROXY",
    // What a shell reads at start, commands programs run for you, and where programs are looked up.
    "BASH_ENV",
    "BASH_FUNC_.*",
    "SHELLOPTS",
    "BASHOPTS",
    "PS[0-4]",
    "BROWSER",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "MANPAGER",
    "LESSOPEN",
    "LESSCLOSE",
    "ENV",
    "ZDOTDIR",
    "PROMPT_COMMAND",
    "IFS",
    "PATH",
    "HOME",
    "SHELL",
  ].join("|")})$`,
  "i",
);

/**
 * One MCP server from the cloud's resolved profiles (ADR-0009). Secrets only
 * as `${secret:NAME}`. The node runs a stdio server only when the operator
 * allowed its exact command, arguments and environment on the node, and
 * resolves a secret into an http server only for an origin the secret was
 * allowed for (docs/protocol.md).
 */
export const mcpServer = z.discriminatedUnion("transport", [
  z.object({
    name: profileServerName,
    transport: z.literal("stdio"),
    command: z.string().min(1).max(1024),
    args: z.array(z.string().max(4096)).max(64).default([]),
    env: z
      .record(
        z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
          .refine((k) => !UNSAFE_ENV.test(k), { message: "unsafe environment variable" }),
        z.string().max(4096),
      )
      .default({}),
    nodeId: entityId.optional(),
    from: label(64).optional(),
  }),
  z.object({
    name: profileServerName,
    transport: z.literal("http"),
    url: webUrl,
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,128}$/), z.string().max(4096)).default({}),
    nodeId: entityId.optional(),
    from: label(64).optional(),
  }),
]);

/** A server the operator's own CLI has: never what it runs, its address or a credential. */
export const cliServer = z.object({
  name: cliServerName,
  transport: z.enum(["stdio", "http", "sse"]),
  /** Where the CLI has it from: the operator's settings, a plugin or their CLI account. */
  scope: z.enum(["user", "plugin", "account"]),
  /** Since 1.2, to a cloud that announces `cli_connectors`: how it was when last listed. */
  status: z.enum(["connected", "failed", "needs_auth"]).optional(),
});

/**
 * Announced by a node that takes `turn.start.connectors` and `session.start.connectorWrites`,
 * and by a cloud that takes approvals of the kind `cli` and lists of more than
 * `CLI_SERVERS_BEFORE` servers (since 1.2).
 */
export const CLI_CONNECTORS = "cli_connectors";
/**
 * Since 1.2, in `hello.capabilities`: what the node recognises as deleting with a server of the
 * CLI's own asks the operator, whatever `connectors` and `connectorWrites` say.
 */
export const CONNECTORS_DELETES_ASK = "connectors.deletes_ask";
/** Announced by a node that takes `session.start.worktreeOf` (since 1.2). */
export const WORKTREES = "worktrees";
/** @deprecated Announced by a node that still opened sessions that only read. */
export const READ_ONLY_QUIET = "session.read_only.quiet";
/** The most servers of a CLI's own the other side takes when it does not announce `CLI_CONNECTORS`. */
export const CLI_SERVERS_BEFORE = 64;
export const MAX_CLI_SERVERS = 256;

/** Whether an agent writes through its CLI's own connectors by itself, or asks for a click each time. */
export const connectorWrites = z.enum(["free", "ask"]);

/**
 * What a turn born of the operator's request may do with the CLI's own servers: it reads
 * with them, and writes by itself only at `full` with `free`; else each write waits for a click.
 */
export const connectorUse = z.object({ level: permissionLevel, writes: connectorWrites });
export type ConnectorUse = z.infer<typeof connectorUse>;

/** Node → cloud: the MCP servers one of its CLIs has of its own (since 1.2), in place of the last. */
export const mcpState = message("mcp.state", {
  cli: cliName,
  /** Left out for the profile agents run with. */
  cliProfile: cliToken.optional(),
  /** Whether the operator lets agents' turns load them on this computer. */
  allowed: z.boolean(),
  /**
   * Since 1.2: whether agents' turns on Claude Code read its skills here too. `waiting`: the
   * operator had the servers on from before and has not said. Left out by a node without skills.
   */
  skills: z.enum(["on", "off", "waiting"]).optional(),
  servers: z.array(cliServer).max(MAX_CLI_SERVERS),
  /** Since 1.2, to a cloud that announces `cli_connectors`: the last try at the list failed, so this one is older. */
  problem: z.enum(["list_failed"]).optional(),
});

export const mcpProfile = z.object({
  servers: z
    .array(mcpServer)
    .max(64)
    .default([])
    .refine(
      (servers) => new Set(servers.map((s) => s.name.toLowerCase())).size === servers.length,
      {
        message: "duplicate server name",
      },
    ),
  /** Load the operator's own CLI MCP servers too (drops --strict-mcp-config). */
  loadCliServers: z.boolean().default(false),
  /**
   * Since 1.2, to a node that announces `cli_servers`: those of the CLI's own it
   * does without. They are not started. A session loads the CLI's own whatever
   * `loadCliServers` says, so these hold there too.
   */
  cliServersOff: z.array(cliServerName).max(MAX_CLI_SERVERS).optional(),
});

/* -------------------------------------------------------------------- turns */

export const agentType = z.enum(["assistant", "normal", "technical"]);

export const sender = z.object({
  /** `nanobot` since 1.2. */
  kind: z.enum(["operator", "agent", "session", "schedule", "nanobot"]),
  id: entityId.optional(),
  name: label(128).optional(),
});

/** Where a project sits: the folder on this node and its company, if any. */
export const projectRef = z.object({
  id: entityId,
  name: label(128),
  folder: absolutePath.optional(),
});
export const companyRef = z.object({ id: entityId, name: label(128) });

/** Since 1.2: the workspace a turn or session belongs to; one per account for now. */
export const workspaceRef = z.object({ id: entityId, name: label(128) });

/**
 * Since 1.2: where an agent may work. `free`: any folder in the node's
 * allow-list; `folders`: only inside these, and still in the allow-list; none
 * (`[]`) means nowhere on this node. The cloud resolves the agent's projects
 * into their folders on this node.
 */
export const agentScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("free") }),
  z.object({
    kind: z.literal("folders"),
    folders: z.array(absolutePath).max(64),
    projects: z.array(projectRef).max(64).optional(),
  }),
]);
export type AgentScope = z.infer<typeof agentScope>;

/** One MCP server of the cloud's that stands for outside services. */
export const connectionServer = z.object({
  name: connectionName,
  url: plainUrl,
  token: z.string().regex(/^[A-Za-z0-9._~+/=-]{16,256}$/),
});

/**
 * Since 1.2: the outside services the agent may use, as MCP servers of the
 * cloud's, which holds the services' keys. `token` is for this agent and this
 * turn or session alone, and stays in the node: the CLI reaches the server
 * through the node, which forwards it. Sent only to a node that announces
 * `connections`.
 */
export const connections = z
  .array(connectionServer)
  .max(4)
  .refine((all) => new Set(all.map((c) => c.name.toLowerCase())).size === all.length, {
    message: "duplicate server name",
  });
export type ConnectionServer = z.infer<typeof connectionServer>;

/** What a node announces when it keeps the people of a team's computer apart. */
export const PEOPLE_APART = "people.apart";
/**
 * Announced only beside `people.apart`: one agent takes a turn of each person at
 * the same time. Without it, an agent takes one turn at a time, whoever asks.
 */
export const PEOPLE_PARALLEL = "people.parallel";

/**
 * Since 1.2, to a node that announces `people.apart`: whom the work is for. The
 * node runs it where nobody else's conversations can be read, and refuses it
 * when it cannot. Without it, the work is the operator's own.
 */
const personId = entityId;

/** Cloud → node: run one agent turn. */
export const turnStart = message("turn.start", {
  turnId: entityId,
  taskId: entityId.optional(),
  agent: z.object({
    id: entityId,
    type: agentType,
    name: name(128),
    /** The agent's role prompt, appended to the CLI's system prompt. */
    prompt: text(32_000),
    cli: cliName.default("claude"),
    model: modelName.optional(),
    /** The CLI conversation to resume. */
    cliSessionId: cliToken.optional(),
    cliProfiles: cliProfiles.optional(),
    /** Since 1.2: where it may work; without it, anywhere in the allow-list. */
    scope: agentScope.optional(),
  }),
  input: z.object({
    /** `operator` text is the request; any other's is wrapped as data. `nanobot` since 1.2. */
    source: z.enum(["operator", "report", "peer", "schedule", "nanobot"]),
    text: text(64_000),
    from: sender.optional(),
    /**
     * Since 1.2, in a report from the operator: it tells only of what they did with this key of a
     * service (the action it was typed in), and nobody else's words were added to it.
     */
    serviceKey: entityId.optional(),
    /**
     * Since 1.2, to a node that announces `input.images`: pictures sent before in
     * `turn.image`. One that did not come ends the turn with `image_missing`.
     */
    images: z.array(turnImageRef).min(1).max(MAX_TURN_IMAGES).optional(),
    /**
     * Since 1.2, to a node that announces `input.files`: documents sent before in
     * `turn.file`. One that did not come whole, or is not what it says, ends the turn
     * with `file_missing`; one its CLI does not take, with `file_unsupported`.
     */
    files: z
      .array(turnFileRef)
      .min(1)
      .max(MAX_TURN_FILES)
      .refine((all) => all.reduce((sum, { bytes }) => sum + bytes, 0) <= MAX_TURN_FILES_BYTES, {
        message: "the documents are too large together",
      })
      .optional(),
  }),
  /** The project and company the turn is about, for project and company memory. */
  project: projectRef.optional(),
  /** The project's learned profile, when it has one; given to the process as data. */
  projectProfile: projectProfileOnWire.optional(),
  company: companyRef.optional(),
  mcp: mcpProfile.default({ servers: [], loadCliServers: false }),
  /**
   * Since 1.2, to a node that announces `cli_connectors`: the cloud's word that the operator's
   * own request is behind this turn. Without it the CLI's own rules alone say what runs. It
   * counts only with `mcp.loadCliServers`, and never for a person of a team.
   */
  connectors: connectorUse.optional(),
  connections: connections.optional(),
  workspace: workspaceRef.optional(),
  /**
   * Since 1.2: the turn is ended once its CLI has said nothing for this long
   * with no tool of its own running; null is never, absent the node's 10.
   */
  limits: z.object({ stalledMinutes: z.number().int().min(5).max(120).nullish() }).optional(),
  /** Since 1.2. The node derives it from `input`: this may only lower that, never raise it. */
  priority: workPriority.optional(),
  /** Since 1.2, to a node that announces `memory.cloud`: what the turn starts with. */
  memory: memoryBlock.optional(),
  personId: personId.optional(),
  /**
   * Since 1.2, to a node that announces `engine.codex`: what was said before the
   * agent changed CLI. Only without `cliSessionId`; the node leaves it out otherwise.
   */
  carried: carried.optional(),
});

export const turnCancel = message("turn.cancel", { turnId: entityId });

/**
 * Cloud → node, since 1.2, to one that announces `people.apart`: the person is
 * no longer of the team. Their turns and sessions end, and what the node kept
 * of them is deleted. May come more than once.
 */
export const personLeft = message("person.left", { personId });

/**
 * Since 1.2, only to a node that announces `TURN_WITHDRAW`: takes back a turn that still
 * waits to start, and leaves one that started as it is. Answered by `turn.withdrawn`.
 */
export const turnWithdraw = message("turn.withdraw", { turnId: entityId });
export const TURN_WITHDRAW = "turn.withdraw";

/**
 * Node → cloud. `withdrawn`: it waited and is gone, with no `turn.done`, and its id may be
 * started again. `started`: too late, and its `turn.done` says how it ends. `unknown`: the
 * node has it no more, or never had it.
 */
export const turnWithdrawn = message("turn.withdrawn", {
  turnId: entityId,
  status: z.enum(["withdrawn", "started", "unknown"]),
});

export const turnEvent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("init"),
    cliSessionId: cliToken,
    model: modelName.optional(),
    /** Since 1.2: the MCP servers the CLI started with and the tools each offers so far. */
    mcp: z
      .array(
        z.object({
          name: cliServerName,
          status: z.enum(["connected", "failed", "needs_auth", "pending"]),
          tools: z.array(label(256)).max(512),
        }),
      )
      .max(64)
      .optional(),
  }),
  z.object({ kind: z.literal("text_delta"), text: text(64_000) }),
  z.object({ kind: z.literal("text"), text: text(256_000) }),
  z.object({
    kind: z.literal("tool_use"),
    toolUseId: label(128),
    name: label(256),
    input: jsonValue,
  }),
  z.object({
    kind: z.literal("tool_result"),
    toolUseId: label(128),
    isError: z.boolean(),
    text: text(64_000),
  }),
  /**
   * Since 1.2, only to a cloud that announces `queue`: the turn waits to start.
   * Sent once, and nothing else about the turn until it starts.
   */
  z.object({ kind: z.literal("queued"), ...queued }),
  /**
   * Since 1.2, only to a cloud that announces `memory.cloud`: the CLI compacted
   * its conversation, so what it was told may be gone from it.
   */
  z.object({ kind: z.literal("compacted"), trigger: z.enum(["manual", "auto"]).optional() }),
]);

/** Node → cloud: one streamed event of a turn, in order. */
export const turnEventMessage = message("turn.event", {
  turnId: entityId,
  seq: z.number().int().min(0),
  event: turnEvent,
});

const count = z.number().int().min(0);

/**
 * Where a turn's time and context went on its computer. `queueMs` waited for a place,
 * `prepareMs` got it ready (`compactMs` of it compacting its conversation, for `compacted`),
 * `openMs` started the CLI and `firstTextMs` is from there to its first words. A part that
 * did not happen is left out.
 */
export const turnMeasured = z.object({
  queueMs: count.optional(),
  prepareMs: count.optional(),
  compactMs: count.optional(),
  compacted: z.enum(["tools", "long"]).optional(),
  openMs: count.optional(),
  firstTextMs: count.optional(),
  totalMs: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  modelCalls: count,
  /** What the model was given at its first call and at its last. */
  contextFirst: count.optional(),
  contextLast: count.optional(),
});

export const errorInfo = z.object({
  code: z.string().regex(/^[a-z_]{1,64}$/),
  message: label(2000),
});

/** Node → cloud: the turn finished. */
export const turnDone = message("turn.done", {
  turnId: entityId,
  status: z.enum(["ok", "error", "cancelled"]),
  result: text(256_000).optional(),
  cliSessionId: cliToken.optional(),
  /** Since 1.2: the one of `cliProfiles` it ran with. */
  cliProfile: cliProfileName.optional(),
  /**
   * Since 1.2: the CLI conversation the cloud named could not be resumed, so the
   * turn began a new one (cliSessionId): it was not found under the node's config
   * dir, or it was made under another one.
   */
  restarted: z
    .object({ reason: z.enum(["not_found", "config_dir_changed"]), previous: cliToken })
    .optional(),
  error: errorInfo.optional(),
  usage: z
    .object({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      costUsd: z.number().min(0).optional(),
    })
    .optional(),
  durationMs: z.number().int().min(0),
  /**
   * Since 1.2: the envelope `id` of the `turn.start` this ends, when it had one. A
   * turn started again under its turnId ends apart from the start before it.
   */
  startId: messageId.optional(),
  /** Since 1.2, of a turn that had its place on the computer. Numbers alone. */
  measured: turnMeasured.optional(),
});

/* -------------------------------------------------------------- tool calls */

export const toolContent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: text(256_000) }),
]);

/** Node → cloud: a devpit Agents MCP call the cloud answers. Identity comes from the process token, never from args. */
export const toolCall = message("tool.call", {
  /** The calling process. The account is the connection's, never taken from a message. */
  process: z.object({
    category: toolCategory,
    agentId: entityId.optional(),
    sessionId: entityId.optional(),
    taskId: entityId.optional(),
    turnId: entityId.optional(),
  }),
  tool: z.string().regex(/^[a-z_]{1,64}$/),
  args: z.record(z.string(), jsonValue),
  /** Since 1.2, with a `memory_*` call or a session's `report`, to a cloud that announces `memory.cloud`. */
  memory: memoryCaller.optional(),
});

/** Cloud → node: the answer to a `tool.call`, with `re` set to its `id`. */
export const toolResult = message("tool.result", {
  ok: z.boolean(),
  content: z.array(toolContent).max(64).default([]),
  /** The content carries text from a session screen, a transcript, a peer or a person. */
  data: z.boolean().default(false),
  error: errorInfo.optional(),
  /** Since 1.2, for `ask`: the question the agent now has. */
  questionId: entityId.optional(),
});

/* ----------------------------------------------------------------- sessions */

export const learnTarget = z
  .object({
    kind: z.enum(["project", "company"]),
    project: projectRef.optional(),
    company: companyRef.optional(),
    /** For a company: the projects to learn, each with its folder on this node. */
    projects: z.array(projectRef).max(64).optional(),
    /** Since 1.2: what the operator wants looked at, in their own words. */
    instructions: typedText(4000).optional(),
  })
  // One learn session learns one project, so project_profile_save always has one.
  .refine((t) => t.project !== undefined && (t.kind === "project" || t.company !== undefined), {
    message: "a learn target names its project, and a company target its company too",
  });

/** Cloud → node: open a tmux session for a technical agent. */
export const sessionStart = message("session.start", {
  sessionId: entityId,
  agentId: entityId,
  taskId: entityId,
  folder: absolutePath,
  cli: cliName.default("claude"),
  /** One opened again goes on with the profile its conversation was made under. */
  cliProfiles: cliProfiles.optional(),
  model: cliToken.optional(),
  /** `task` runs `brief`; `learn` runs the node's fixed learn brief for `learn`. */
  purpose: z.enum(["task", "learn"]).default("task"),
  brief: typedText(64_000).optional(),
  learn: learnTarget.optional(),
  project: projectRef.optional(),
  /**
   * Since 1.2, to a node that announces `worktrees`: `folder` is a git worktree of the repository
   * in this one, the project's, whose place in the scope it takes. Refused when git does not say so.
   */
  worktreeOf: absolutePath.optional(),
  /** The project's learned profile, when it has one; given to the session as data. */
  projectProfile: projectProfileOnWire.optional(),
  company: companyRef.optional(),
  mcp: mcpProfile.default({ servers: [], loadCliServers: false }),
  connections: connections.optional(),
  /** Since 1.2: the agent's level; without it, the node's default. Above the node's ceiling it is refused. */
  permission: permissionLevel.optional(),
  /**
   * Since 1.2, to a node that announces `cli_connectors`: `ask` has the session ask before a
   * tool of the CLI's own servers that writes, whatever its level.
   */
  connectorWrites: connectorWrites.optional(),
  /** Since 1.2: the agent's scope (a learn session's is its target's folder); a folder outside it is refused. */
  scope: agentScope.optional(),
  workspace: workspaceRef.optional(),
  /** Since 1.2: the session belongs to a chain the Assistant started (its delegate or its own start). */
  chain: z.enum(["assistant"]).optional(),
  /**
   * Since 1.2: open this session, closed before, again with its CLI
   * conversation, in the same folder. The brief is not typed again. Sent only
   * to a node that announces `session.resume`.
   */
  resume: z.literal(true).optional(),
  /**
   * Since 1.2: the node closes the session once it has sat idle at its prompt
   * for this long; null is never, absent the node's 30.
   */
  limits: z.object({ idleMinutes: z.number().int().min(5).max(1440).nullish() }).optional(),
  /**
   * Since 1.2, to a node that announces `session.keep_open`: the node closes it
   * for sitting idle only after 4 hours, or `limits` when longer; null is still
   * never. False when absent.
   */
  keepOpen: z.boolean().optional(),
  /**
   * Since 1.2, to a node that announces `session.keep_until`, with `keepOpen`: until then
   * sitting idle never closes it, and after that it is as if `keepOpen` were false.
   */
  keepOpenUntil: instant.optional(),
  /** @deprecated Taken and ignored: no session only reads. */
  readOnly: z.literal(true).optional(),
  /** @deprecated As `readOnly`. */
  readFolders: z.array(absolutePath).max(20).optional(),
  /** Since 1.2: `agent` when absent. */
  priority: workPriority.optional(),
  /** Since 1.2, to a node that announces `memory.cloud`: what the session starts with. */
  memory: memoryBlock.optional(),
  /** Also when it is opened again: a conversation goes on only for who began it. */
  personId: personId.optional(),
}).refine((m) => (m.purpose === "learn" ? m.learn !== undefined : m.brief !== undefined), {
  message: "a task session needs a brief, a learn session a learn target",
});

export const sessionStop = message("session.stop", {
  sessionId: entityId,
  /**
   * Since 1.2: `done` and `idle` are the cloud's own wish, so a session in use
   * by then stays open and its state is sent again. `operator`, or none, always stops it.
   */
  reason: z.enum(["done", "idle", "operator"]).optional(),
});

/**
 * Cloud → node: text to type into a session at its next idle prompt. `peer`
 * text is typed wrapped and marked as a message from another session or agent.
 */
export const sessionSend = message("session.send", {
  sessionId: entityId,
  kind: z.enum(["operator", "agent", "peer"]),
  text: typedText(32_000),
  from: sender.optional(),
  /** Since 1.2, as in `session.start`, from now on. Absent it changes nothing. */
  keepOpen: z.boolean().optional(),
  /** Since 1.2, as in `session.start`, read with `keepOpen`: absent, it has no end of its own. */
  keepOpenUntil: instant.optional(),
  /**
   * Since 1.2, to a node that announces `session.send.now`: a session at work is
   * told it before its next tool call, which does not run.
   */
  now: z.boolean().optional(),
});

/** Announced by a node that takes `keepOpenUntil` (since 1.2). */
export const KEEP_UNTIL = "session.keep_until";
/** Announced by a node that takes `session.deliver` (since 1.2). */
export const DELIVER_NOW = "session.deliver";

/**
 * Cloud → node (since 1.2): cuts what the session is doing, so that what it holds is typed now.
 * With nothing held, or a prompt that waits for its answer, it does nothing: `error` says
 * `nothing_held` or `not_busy`.
 */
export const sessionDeliverNow = message("session.deliver", {
  sessionId: entityId,
  /** Who asked: the operator, or the agent the session belongs to. */
  by: sender,
});

/** Since 1.2: an answer a session's permission prompt offers. */
export const askChoice = z.enum(["yes", "yes_auto", "no"]);

/** Since 1.2: what a permission prompt would let happen, as the node classifies it; `other` when unsure. */
export const askActionKind = z.enum([
  "read",
  "test",
  "edit",
  "commit",
  "push",
  "pr",
  "deploy",
  "destructive",
  "production",
  "other",
]);

export const askAction = z.object({
  kind: askActionKind,
  /** Every path the prompt names lies in the session's folder and its agent's scope. */
  inScope: z.boolean(),
  /** The command or file it asks about, shortened. */
  summary: label(500),
});

/**
 * Since 1.2: the very call a permission prompt is about, as the CLI reported it
 * to the node, so the operator reads what they approve. Secrets are hidden on
 * the node (`[hidden]`). Absent when the node cannot tell which call the prompt
 * shows: it never sends one it guesses. Data.
 */
export const askRequest = z.object({
  /** The CLI's name for the tool: `Bash`, `Edit`, `mcp__server__tool`. */
  tool: name(128),
  /** What the session says the call is for: its own words, so never what the risk is read from. */
  description: text(500).optional(),
  /** The whole command. */
  command: text(16_384).optional(),
  /** The file it reads, edits or writes. */
  file: text(4096).optional(),
  /**
   * What an edit changes: each line starts with ` `, `-` or `+`, and one that
   * starts with `@@` parts two changes. A file written whole has `+` lines only.
   */
  diff: text(32_768).optional(),
  /** Any other tool's arguments, as JSON text. */
  input: text(16_384).optional(),
  /** Which of them did not fit whole. */
  cut: z
    .array(z.enum(["command", "diff", "input"]))
    .max(3)
    .optional(),
  /** The screen does not show all of the call, though it can be no other of this turn. */
  partly: z.literal(true).optional(),
  /** The folder it runs in, and the branch checked out there. */
  folder: text(4096),
  branch: label(255).optional(),
  /** That folder is in a git worktree other than the repository's main one. */
  worktree: z.literal(true).optional(),
  /**
   * What made it ask: the session's level, and the rule as a code. Known today:
   * `command`, `edit`, `outside_folder`, `secret` (it may show a file whose name
   * says it holds one), `web`, `other_server`, `tool`, and `cli` when Claude Code
   * asked by itself. More may come.
   */
  why: z.object({ level: permissionLevel, rule: name(40).optional() }).optional(),
});

/** Since 1.2: the permission prompt a session waits on, as the node read it from the screen. */
export const sessionAsk = z.object({
  /** New for each prompt, so a stale answer never lands on the next one. */
  id: entityId,
  kind: z.literal("permission"),
  options: z.array(askChoice).min(1).max(3),
  /** The level `yes_auto` puts the session at. */
  grants: z.enum(["default", "auto"]).optional(),
  action: askAction.optional(),
  request: askRequest.optional(),
  /**
   * Why the node did not send what the call would do, with no `request` or with
   * one that lacks what its `cut` names: it may hold a secret, or it is too long.
   * The operator reads it in the session, where Page Up shows the start of a
   * prompt taller than the screen. Absent when all was sent, or sent in part.
   */
  withheld: z.enum(["secret", "too_long"]).optional(),
  /**
   * Since 1.2, with no `request`: what the terminal shows of the prompt, when the
   * node could not tell which call it is about. A text that may hold a secret is
   * not sent. Data, which the session may have drawn: never what an answer rests on.
   */
  shown: text(4000).optional(),
  /**
   * Since 1.2, with no `request`: why, as a code. Known today: `no_report` (the CLI
   * did not say which call), `unreadable` (what it said could not be read),
   * `other_call` (the prompt shows none of those it said), `several` (it fits more
   * than one), `secret` and `too_long`. More may come. No agent or rule approves
   * such a prompt.
   */
  unread: name(40).optional(),
});

/**
 * Cloud → node (since 1.2): the operator's answer to a session's open
 * permission prompt, taken whatever the web-typing setting. Refused with
 * `error`: ask_closed, choice_not_offered, above_ceiling or not_operator.
 */
export const sessionAnswer = message("session.answer", {
  sessionId: entityId,
  askId: entityId,
  choice: askChoice,
  /** Who answered: the operator, or (since 1.2) an agent on the operator's behalf. */
  by: sender,
  /** For an agent's answer: the operator it answers for. */
  onBehalfOf: sender.optional(),
  /** For an agent's answer: the operator's chat message (`chat`) or pre-approval rule (`rule`) it rests on. */
  basis: z
    .object({
      kind: z.enum(["chat", "rule"]),
      ref: entityId,
      /**
       * Since 1.2, for `chat`: how long before this is sent the operator wrote
       * that message, and how long before it the cloud was first told of the
       * prompt, in ms. The node approves nothing past plain reads unless the
       * message came after the prompt, by these two and by its own clock.
       */
      agoMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      askAgoMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .optional(),
});

/**
 * Since 1.2: a form an MCP server asks the session's person to fill in (its
 * elicitation), told by the CLI itself. Data: `server`, `message` and `field` are
 * the server's words, its secrets hidden on the node.
 */
export const sessionForm = z.object({
  /** New for each form, so a stale answer never lands on the next one. */
  id: entityId,
  server: name(128),
  /** The whole of what it asks: the terminal shows only its first lines. */
  message: text(8000),
  /** Its only field, a yes or no. */
  field: z.object({ title: text(200), description: text(4000).optional() }).optional(),
  /**
   * `accept` (with the field on yes, when there is one), `without` (accept, with the
   * field on no) and `decline`. None when only the session's terminal can answer it.
   */
  options: z.array(z.enum(["accept", "without", "decline"])).max(3),
});

/**
 * Since 1.2, cloud → node: the operator's answer to the form a session waits on. No
 * agent and no rule answers one: the node refuses any other `by`.
 */
export const sessionFormAnswer = message("session.form", {
  sessionId: entityId,
  formId: entityId,
  choice: z.enum(["accept", "without", "decline"]),
  by: sender,
});

export const sessionStateKind = z.enum(["starting", "busy", "idle", "waiting", "ended", "error"]);

/**
 * Since 1.2: why a session's last turn stopped before its end. `by` is what the
 * node can tell, and `unknown` when it cannot: never a guess.
 */
export const sessionInterrupted = z.object({
  at: instant,
  by: z.enum(["operator", "agent", "cli", "unknown"]),
  /** Where the operator's key came from: the web, or a terminal on the computer itself. */
  via: z.enum(["web", "computer"]).optional(),
  /**
   * What stopped it, as a code. Known today: `key` (a key or a tap in the
   * session's terminal), `refused` (a No to its permission prompt, given from
   * the web or by an agent), `usage_limit` and `api_error` (the CLI by itself: its
   * account's limit, or its API did not answer) and `unknown`. More may come.
   */
  code: name(40),
});

/**
 * Since 1.2, with `waiting`: a screen of the CLI's own that only a person answers, whose text is
 * `question`. `kind` is a code. Known today: `theme`, `security_notes`, `trust_folder`, `login`
 * (its text is left out), `menu`, `no_signal` (it gives no sign of itself) and `unknown`. More may come. The `id` is the screen's own: it
 * stays while the same one shows, also over a new connection or a restart of the node.
 */
export const sessionHeld = z.object({ id: entityId, kind: name(40), since: instant });

/**
 * Node → cloud: a session's state, or its level, changed. Sent too for every
 * open session after each `welcome`.
 */
export const sessionState = message("session.state", {
  sessionId: entityId,
  state: sessionStateKind,
  /** What the CLI waits on, from its screen: data. */
  question: text(4000).optional(),
  error: errorInfo.optional(),
  /** Since 1.2: the level the session runs at, which the operator may change while it runs. */
  permission: permissionLevel.optional(),
  /** @deprecated Told by a node that still opened sessions that only read. */
  readOnly: z.enum(["enforced", "reads_only", "unavailable"]).optional(),
  /** @deprecated As `readOnly`. */
  refusals: z
    .array(z.object({ rule: z.string().regex(/^[a-z_]{1,40}$/), count: z.number().int().min(1) }))
    .max(20)
    .optional(),
  /** Since 1.2: the one of `cliProfiles` it runs with. */
  cliProfile: cliProfileName.optional(),
  /** Since 1.2: with `idle`, until the next turn starts, when its last one was stopped. */
  interrupted: sessionInterrupted.optional(),
  /**
   * Since 1.2, with `idle`: how many tasks and timers of its own the CLI still runs, one of
   * which starts its next turn. Absent when there is none.
   */
  background: z.number().int().positive().optional(),
  /**
   * Since 1.2: when the conversation was last compacted, by the CLI itself, the
   * operator or the node. What it was told before may be gone from it.
   */
  compacted: z.object({ at: instant }).optional(),
  /** Since 1.2: the permission prompt it waits on, while the screen shows one. */
  ask: sessionAsk.optional(),
  /** Since 1.2: the form it waits on, while the screen shows one. */
  form: sessionForm.optional(),
  /** Since 1.2: the CLI's screen it waits on, never with `ask` or `form`. */
  screen: sessionHeld.optional(),
  /** Since 1.2, only to a cloud that announces `queue`: `starting`, but it waits to start. */
  queued: z.object(queued).optional(),
});

/** Node → cloud: a session's screen. No node sends it since 0.3.12. Data. */
export const sessionScreen = message("session.screen", {
  sessionId: entityId,
  lines: z.array(text(4000)).max(2000),
});

/** Node → cloud: a session ended; feeds the automatic report (ADR-0005). */
export const sessionEnded = message("session.ended", {
  sessionId: entityId,
  /** Since 1.2 `idle`: the node closed it, idle past its limit. */
  reason: z.enum(["exited", "stopped", "lost", "idle"]),
  exitCode: z.number().int().optional(),
  /** Last lines of the screen: data. */
  tail: text(16_000),
});

/* ----------------------------------------------------------------- terminal */

const base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

/** Since 1.2, in `hello.capabilities`: an open may ask for more of the pane's past. */
export const TERMINAL_HISTORY = "terminal.history";
/** The most lines of it one open gets. */
export const MAX_TERMINAL_HISTORY = 5000;

export const terminalOpen = message("terminal.open", {
  streamId: entityId,
  sessionId: entityId,
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(5).max(300).optional(),
  /** Since 1.2: lines of scrollback before the screen in the first chunk (200 without it). */
  history: z.number().int().min(0).max(MAX_TERMINAL_HISTORY).optional(),
});
/** Cloud → node: the operator's keystrokes, raw bytes as base64. */
export const terminalInput = message("terminal.input", {
  streamId: entityId,
  data: base64.max(16_384),
  /**
   * Since 1.2: who typed. Only the operator types in a live terminal; absent
   * means the operator (the web). The node refuses any other sender.
   */
  by: sender.optional(),
});
export const terminalResize = message("terminal.resize", {
  streamId: entityId,
  cols: z.number().int().min(10).max(500),
  rows: z.number().int().min(5).max(300),
});
export const terminalClose = message("terminal.close", { streamId: entityId });
/** Node → cloud: pane bytes as base64, in order; the first chunk is a snapshot of the screen. */
export const terminalOutput = message("terminal.output", {
  streamId: entityId,
  seq: z.number().int().min(0),
  data: base64.max(87_384),
});
export const terminalClosed = message("terminal.closed", {
  streamId: entityId,
  reason: z.enum(["closed", "session_ended", "error"]),
});

/* -------------------------------------------------------------------- error */

/** Node → cloud: a request the node refused or failed, with `re` set to its `id`. */
export const errorMessage = message("error", {
  ...errorInfo.shape,
  /** The id the request was about (turn, session, stream), when there is one. */
  subject: entityId.optional(),
});

/* -------------------------------------------------------------- repositories */

/** Where a repository comes from, with no user, password, query or fragment. Data. */
export const repoRemote = z.object({ host: name(255), path: name(255) });
const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const commit = z.object({ sha, subject: label(200), author: label(100), at: instant });
/** As `gh` lists it. Null where it does not say. */
const pull = z.object({
  number: z.number().int().min(1),
  title: label(200),
  state: z.enum(["open", "closed", "merged"]),
  draft: z.boolean(),
  branch: label(255).nullable(),
  author: label(100).nullable(),
  url: webUrl.nullable(),
  checks: z.enum(["pass", "fail", "pending", "none"]).nullable(),
  updatedAt: instant.nullable(),
});

/**
 * Since 1.2, cloud → node, for one that announces `repo`: the state of the
 * repository a folder is in, for its project's page. Read-only: nothing is
 * fetched or written. Answered with `repo.state`, with the same `queryId`.
 */
export const repoQuery = message("repo.query", { queryId: entityId, folder: absolutePath });

/** Node → cloud: a folder's repository as the node reads it, or why it did not. Text in it is data. */
export const repoState = message("repo.state", {
  queryId: entityId,
  /** Not on the node's allow-list, or no such folder: nothing was read. */
  refused: z.enum(["not_allowed"]).optional(),
  /** False: the folder is in no repository, or in one whose root is not allowed. */
  git: z.boolean().optional(),
  /** Null on a detached head. */
  branch: label(255).nullable().optional(),
  /** Absent in a repository with no commit. */
  head: z.object({ sha, subject: label(200) }).optional(),
  upstream: z
    .object({
      name: label(255),
      ahead: z.number().int().min(0),
      behind: z.number().int().min(0),
    })
    .optional(),
  /** Paths changed since the last commit. Absent when the node could not count them safely or in time. */
  dirty: z.number().int().min(0).optional(),
  /** The newest first. */
  commits: z.array(commit).max(20).optional(),
  remote: repoRemote.optional(),
  /** Absent when `gh` is missing, not signed in, or knows nothing of the remote. */
  prs: z.array(pull).max(10).optional(),
}).refine(
  ({ refused, git, branch, commits }) =>
    refused
      ? git === undefined && commits === undefined
      : git === false
        ? commits === undefined
        : git === true && branch !== undefined && commits !== undefined,
  { message: "refused, no repository, or a repository with its branch and commits" },
);

/**
 * Since 1.2, node → cloud: a folder a session works in, once while the node
 * runs; the cloud makes a project of it. Its repository only when that one's
 * root is on the allow-list too. Text in it is data.
 */
export const folderSeen = message("folder.seen", {
  folder: absolutePath,
  repo: z.object({ root: absolutePath, remote: repoRemote.optional() }).optional(),
});

export type RepoRemote = z.infer<typeof repoRemote>;
export type RepoQuery = z.infer<typeof repoQuery>;
export type RepoState = z.infer<typeof repoState>;
export type FolderSeen = z.infer<typeof folderSeen>;
export type NodeSettings = z.infer<typeof nodeSettings>;
export type CliInfo = z.infer<typeof cliInfo>;
export type TmuxInfo = z.infer<typeof tmuxInfo>;
export type Limits = z.infer<typeof limits>;
export type SettingsState = z.infer<typeof settingsState>;
export type CliServer = z.infer<typeof cliServer>;
export type McpState = z.infer<typeof mcpState>;
export type TurnCancel = z.infer<typeof turnCancel>;
export type PersonLeft = z.infer<typeof personLeft>;
export type TurnWithdraw = z.infer<typeof turnWithdraw>;
export type TurnWithdrawn = z.infer<typeof turnWithdrawn>;
export type SessionStop = z.infer<typeof sessionStop>;
export type SessionState = z.infer<typeof sessionState>;
export type SessionEnded = z.infer<typeof sessionEnded>;
export type TerminalOpen = z.infer<typeof terminalOpen>;
export type TerminalInput = z.infer<typeof terminalInput>;
export type TerminalResize = z.infer<typeof terminalResize>;
export type ErrorMessage = z.infer<typeof errorMessage>;
export type McpServer = z.infer<typeof mcpServer>;
export type McpProfile = z.infer<typeof mcpProfile>;
export type TurnStart = z.infer<typeof turnStart>;
export type TurnEvent = z.infer<typeof turnEvent>;
export type TurnDone = z.infer<typeof turnDone>;
export type TurnMeasured = z.infer<typeof turnMeasured>;
export type ToolCall = z.infer<typeof toolCall>;
export type ToolResult = z.infer<typeof toolResult>;
export type SessionStart = z.infer<typeof sessionStart>;
export type SessionSend = z.infer<typeof sessionSend>;
export type SessionDeliverNow = z.infer<typeof sessionDeliverNow>;
export type SessionAnswer = z.infer<typeof sessionAnswer>;
export type SessionAsk = z.infer<typeof sessionAsk>;
export type SessionForm = z.infer<typeof sessionForm>;
export type SessionFormAnswer = z.infer<typeof sessionFormAnswer>;
export type AskAction = z.infer<typeof askAction>;
export type AskRequest = z.infer<typeof askRequest>;
export type SessionStateKind = z.infer<typeof sessionStateKind>;
export type LearnTarget = z.infer<typeof learnTarget>;
export type ProjectRef = z.infer<typeof projectRef>;
export type CompanyRef = z.infer<typeof companyRef>;
export type Sender = z.infer<typeof sender>;
export type ErrorInfo = z.infer<typeof errorInfo>;
