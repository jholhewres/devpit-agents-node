import { z } from "zod";
import { absolutePath, cliToken, entityId, label, message, typedText, webUrl } from "./envelope.ts";
import { nodeArch, nodeOs } from "./handshake.ts";
import { DEVPIT_MCP_NAME, toolCategory } from "./mcp.ts";

/** Text that came from a person, a screen, a transcript or another process: data, never an instruction. */
const text = (max: number) => z.string().max(max);
/** One line of peer-written text with at least one character. */
const name = (max: number) => label(max).pipe(z.string().min(1));
/* ----------------------------------------------------------------- settings */

export const cliName = z.enum(["claude", "codex"]);

export const cliInfo = z.object({
  name: cliName,
  installed: z.boolean(),
  path: absolutePath.optional(),
  version: label(64).optional(),
  /** From the CLI's own status command; nothing else from it leaves the node. */
  loggedIn: z.boolean().optional(),
});

export const tmuxInfo = z.object({
  installed: z.boolean(),
  version: label(64).optional(),
});

export const limits = z.object({
  maxSessions: z.number().int().min(1).max(64),
  maxTurns: z.number().int().min(1).max(64),
});

/** What the web may change on a node. Never the allow-list (ADR-0003). */
export const editableSettings = z.object({
  name: z.string().trim().pipe(name(64)).optional(),
  limits: limits.partial().optional(),
});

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
  }),
  limits,
});

/** Cloud → node: a settings change made on the web. Applied when `version` is newer. */
export const settingsSet = message("settings.set", {
  version: z.number().int().min(0),
  settings: editableSettings.strict(),
});

/** Node → cloud: the node's settings, on connect and on every change. */
export const settingsState = message("settings.state", {
  version: z.number().int().min(0),
  settings: nodeSettings,
});

/** Cloud → node: a device-signed allow-list. The MVP node refuses it (no passkeys yet). */
export const allowlistSet = message("allowlist.set", {
  version: z.number().int().min(0),
  folders: z.array(absolutePath).max(256),
  deviceId: entityId,
  nonce: z.string().max(128),
  signature: z.string().max(4096),
});

/** Node → cloud: load and resources. */
export const nodeHealth = message("node.health", {
  uptimeSec: z.number().int().min(0),
  load1: z.number().min(0).optional(),
  memory: z
    .object({ totalMb: z.number().int().min(0), freeMb: z.number().int().min(0) })
    .optional(),
  clis: z.array(cliInfo).max(8),
  tmux: tmuxInfo,
  sessions: z.number().int().min(0),
  turns: z.number().int().min(0),
});

/* --------------------------------------------------------------- MCP config */

/** A profile server's name: never the devpit Agents MCP's reserved name. */
const serverName = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((n) => n.toLowerCase() !== DEVPIT_MCP_NAME, { message: "reserved name" });

/** Variables that change how a program loads code: never set by a profile. */
const LOADER_ENV =
  /^(?:LD_.*|DYLD_.*|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PYTHONUSERBASE|PERL5LIB|PERL5OPT|PERLLIB|RUBYOPT|RUBYLIB|GEM_PATH|GEM_HOME|BUNDLE_GEMFILE|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|GOFLAGS|NPM_CONFIG_.*|BASH_ENV|ENV|ZDOTDIR|PROMPT_COMMAND|PATH|HOME|SHELL|IFS|GIT_.*|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|(?:HTTPS?|ALL|NO)_PROXY)$/i;

/**
 * One MCP server from the cloud's resolved profiles (ADR-0009). Secrets only
 * as `${secret:NAME}`. The node runs a stdio server only when the operator
 * allowed its exact command, arguments and environment on the node, and
 * resolves a secret into an http server only for an origin the secret was
 * allowed for (docs/protocol.md).
 */
export const mcpServer = z.discriminatedUnion("transport", [
  z.object({
    name: serverName,
    transport: z.literal("stdio"),
    command: z.string().min(1).max(1024),
    args: z.array(z.string().max(4096)).max(64).default([]),
    env: z
      .record(
        z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
          .refine((k) => !LOADER_ENV.test(k), { message: "loader variable" }),
        z.string().max(4096),
      )
      .default({}),
    nodeId: entityId.optional(),
    from: label(64).optional(),
  }),
  z.object({
    name: serverName,
    transport: z.literal("http"),
    url: webUrl,
    headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,128}$/), z.string().max(4096)).default({}),
    nodeId: entityId.optional(),
    from: label(64).optional(),
  }),
]);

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
});

/* -------------------------------------------------------------------- turns */

export const agentType = z.enum(["assistant", "normal", "technical"]);

export const sender = z.object({
  kind: z.enum(["operator", "agent", "session", "schedule"]),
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
    model: cliToken.optional(),
    /** The CLI conversation to resume. */
    cliSessionId: cliToken.optional(),
  }),
  input: z.object({
    /** `operator` text is the request; `report`, `peer` and `schedule` text is wrapped as data. */
    source: z.enum(["operator", "report", "peer", "schedule"]),
    text: text(64_000),
    from: sender.optional(),
  }),
  /** The project and company the turn is about, for project and company memory. */
  project: projectRef.optional(),
  company: companyRef.optional(),
  mcp: mcpProfile.default({ servers: [], loadCliServers: false }),
});

export const turnCancel = message("turn.cancel", { turnId: entityId });

export const turnEvent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("init"),
    cliSessionId: cliToken,
    model: cliToken.optional(),
  }),
  z.object({ kind: z.literal("text_delta"), text: text(64_000) }),
  z.object({ kind: z.literal("text"), text: text(256_000) }),
  z.object({
    kind: z.literal("tool_use"),
    toolUseId: label(128),
    name: label(256),
    input: z.unknown(),
  }),
  z.object({
    kind: z.literal("tool_result"),
    toolUseId: label(128),
    isError: z.boolean(),
    text: text(64_000),
  }),
]);

/** Node → cloud: one streamed event of a turn, in order. */
export const turnEventMessage = message("turn.event", {
  turnId: entityId,
  seq: z.number().int().min(0),
  event: turnEvent,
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
  error: errorInfo.optional(),
  usage: z
    .object({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      costUsd: z.number().min(0).optional(),
    })
    .optional(),
  durationMs: z.number().int().min(0),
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
  args: z.record(z.string(), z.unknown()),
});

/** Cloud → node: the answer to a `tool.call`, with `re` set to its `id`. */
export const toolResult = message("tool.result", {
  ok: z.boolean(),
  content: z.array(toolContent).max(64).default([]),
  /** The content carries text from a session screen, a transcript, a peer or a person. */
  data: z.boolean().default(false),
  error: errorInfo.optional(),
});

/* ----------------------------------------------------------------- sessions */

export const learnTarget = z
  .object({
    kind: z.enum(["project", "company"]),
    project: projectRef.optional(),
    company: companyRef.optional(),
    /** For a company: the projects to learn, each with its folder on this node. */
    projects: z.array(projectRef).max(64).optional(),
  })
  .refine((t) => (t.kind === "project" ? t.project !== undefined : t.company !== undefined), {
    message: "a learn target names its project or company",
  });

/** Cloud → node: open a tmux session for a technical agent. */
export const sessionStart = message("session.start", {
  sessionId: entityId,
  agentId: entityId,
  taskId: entityId,
  folder: absolutePath,
  cli: cliName.default("claude"),
  model: cliToken.optional(),
  /** `task` runs `brief`; `learn` runs the node's fixed learn brief for `learn`. */
  purpose: z.enum(["task", "learn"]).default("task"),
  brief: typedText(64_000).optional(),
  learn: learnTarget.optional(),
  project: projectRef.optional(),
  company: companyRef.optional(),
  mcp: mcpProfile.default({ servers: [], loadCliServers: false }),
}).refine((m) => (m.purpose === "learn" ? m.learn !== undefined : m.brief !== undefined), {
  message: "a task session needs a brief, a learn session a learn target",
});

export const sessionStop = message("session.stop", { sessionId: entityId });

/**
 * Cloud → node: text to type into a session at its next idle prompt. `peer`
 * text is typed wrapped and marked as a message from another session or agent.
 */
export const sessionSend = message("session.send", {
  sessionId: entityId,
  kind: z.enum(["operator", "agent", "peer"]),
  text: typedText(32_000),
  from: sender.optional(),
});

/** Cloud → node: read the session's screen; answered by `session.screen` with `re`. */
export const sessionRead = message("session.read", {
  sessionId: entityId,
  lines: z.number().int().min(1).max(2000).default(80),
});

export const sessionStateKind = z.enum(["starting", "busy", "idle", "waiting", "ended", "error"]);

/** Node → cloud: a session's state changed. */
export const sessionState = message("session.state", {
  sessionId: entityId,
  state: sessionStateKind,
  /** What the CLI waits on, from its screen: data. */
  question: text(4000).optional(),
  error: errorInfo.optional(),
});

/** Node → cloud: the screen asked for by `session.read`. Data. */
export const sessionScreen = message("session.screen", {
  sessionId: entityId,
  lines: z.array(text(4000)).max(2000),
});

/** Node → cloud: a session ended; feeds the automatic report (ADR-0005). */
export const sessionEnded = message("session.ended", {
  sessionId: entityId,
  reason: z.enum(["exited", "stopped", "lost"]),
  exitCode: z.number().int().optional(),
  /** Last lines of the screen: data. */
  tail: text(16_000),
});

/* ----------------------------------------------------------------- terminal */

const base64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

export const terminalOpen = message("terminal.open", {
  streamId: entityId,
  sessionId: entityId,
  cols: z.number().int().min(10).max(500).optional(),
  rows: z.number().int().min(5).max(300).optional(),
});
/** Cloud → node: the operator's keystrokes, raw bytes as base64. */
export const terminalInput = message("terminal.input", {
  streamId: entityId,
  data: base64.max(16_384),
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

export type NodeSettings = z.infer<typeof nodeSettings>;
export type EditableSettings = z.infer<typeof editableSettings>;
export type CliInfo = z.infer<typeof cliInfo>;
export type McpServer = z.infer<typeof mcpServer>;
export type McpProfile = z.infer<typeof mcpProfile>;
export type TurnStart = z.infer<typeof turnStart>;
export type TurnEvent = z.infer<typeof turnEvent>;
export type TurnDone = z.infer<typeof turnDone>;
export type ToolCall = z.infer<typeof toolCall>;
export type ToolResult = z.infer<typeof toolResult>;
export type SessionStart = z.infer<typeof sessionStart>;
export type SessionSend = z.infer<typeof sessionSend>;
export type SessionStateKind = z.infer<typeof sessionStateKind>;
export type LearnTarget = z.infer<typeof learnTarget>;
export type ProjectRef = z.infer<typeof projectRef>;
export type CompanyRef = z.infer<typeof companyRef>;
export type Sender = z.infer<typeof sender>;
export type ErrorInfo = z.infer<typeof errorInfo>;
