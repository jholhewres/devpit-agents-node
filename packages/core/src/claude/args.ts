import { childEnv } from "../env.ts";
import { DENIED_TOOLS } from "../sessions/guard.ts";
import { type SourceChoice, settingSources } from "../sessions/sources.ts";
import { WITH_HOOKS } from "./with-hooks.ts";

/** With built-ins off, the CLI cannot discover deferred MCP tools. Load their schemas up front. */
export function headlessEnv(env?: Record<string, string | undefined>): Record<string, string> {
  return { ...childEnv(env), ENABLE_TOOL_SEARCH: "false" };
}

/** The one built-in tool of a turn: it only finds the MCP tools the turn already has. */
export const FINDER = "ToolSearch";

/**
 * A turn's environment. Every tool but the few of devpit's it nearly always needs waits
 * until it looks for it: all of them in each call would fill most of what the model reads.
 */
export function turnEnv(env?: Record<string, string | undefined>): Record<string, string> {
  return { ...headlessEnv(env), ENABLE_TOOL_SEARCH: "true" };
}

/**
 * Given a server by `--mcp-config`, as devpit's always is, Claude Code holds the first message
 * until every other one connected or gave up, over a minute with a broken one (measured with
 * 2.1.357). This caps that wait; a CLI that does not know it waits as before.
 */
export const NO_WAIT = { CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "5000" };
/** Builds the headless CLI command for a turn. Input goes on stdin, never through a shell. */
export function claudeTurnArgs(input: {
  bin: string;
  configPath: string;
  strict: boolean;
  allowedServers: string[];
  /** Tools of other servers that only read, which the operator lets run unasked. */
  reads?: string[];
  promptPath: string;
  /** Leaves some of the CLI's own MCP servers out. */
  settingsPath?: string;
  /** Which of the CLI's own settings load; built-in tools stay off either way. */
  sources?: SourceChoice;
  model?: string;
  resume?: string;
}): string[] {
  const args = [
    input.bin,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--mcp-config",
    input.configPath,
    ...(input.strict ? ["--strict-mcp-config"] : []),
    "--settings",
    input.settingsPath ?? JSON.stringify({ env: WITH_HOOKS }),
    "--setting-sources",
    settingSources(input.sources ?? "user"),
    // No other built-in tool: Read, Grep and the like run unasked in the working folder.
    "--tools",
    FINDER,
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    [...input.allowedServers.map((s) => `mcp__${s}`), ...(input.reads ?? [])].join(","),
    "--append-system-prompt-file",
    input.promptPath,
  ];
  if (DENIED_TOOLS.length) args.push("--disallowedTools", DENIED_TOOLS.join(","));
  if (input.model) args.push("--model", input.model);
  if (input.resume) args.push("--resume", input.resume);
  return args;
}

/**
 * The command line of a NanoBot's run: the model and nothing else but the tools
 * its order brings. Each flag shuts one door, and what the CLI says it started
 * with is checked all the same.
 */
export function nanobotArgs(input: {
  bin: string;
  model?: string;
  mcpPath: string;
  promptPath: string;
  /** The tools the CLI may use, by its names, and the node's settings for it. */
  tools?: { names: string[]; settingsPath: string };
}): string[] {
  const { names, settingsPath } = input.tools ?? { names: [] };
  return [
    input.bin,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    // No MCP server but the one the config given may name: no other is read.
    "--mcp-config",
    input.mcpPath,
    "--strict-mcp-config",
    // None of the operator's settings: their hooks, plugins and CLAUDE.md add context.
    "--setting-sources",
    "",
    ...(settingsPath ? ["--settings", settingsPath] : []),
    "--tools",
    names.filter((name) => !name.startsWith("mcp__")).join(","),
    ...(names.length ? ["--allowedTools", names.join(",")] : []),
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--system-prompt-file",
    input.promptPath,
    ...(input.model ? ["--model", input.model] : []),
  ];
}

/**
 * The command line of a NanoBot's run as its agent: the servers its config
 * names, the CLI's web search when it has the web, and nothing else. None of the
 * operator's settings, nothing kept after it: a conversation of its own.
 */
export function agentRunArgs(input: {
  bin: string;
  model?: string;
  configPath: string;
  promptPath: string;
  /** Servers it may use in full. Never include a mission's profile servers here. */
  servers: string[];
  /** Only these fully qualified tools of a mission's profile servers. */
  exactTools?: string[];
  /** The CLI's own tools it may use: its web search, or none. */
  builtIn: string[];
  /** The node's settings for it: the hook its searches ask before. */
  settingsPath?: string;
}): string[] {
  return [
    input.bin,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--mcp-config",
    input.configPath,
    "--strict-mcp-config",
    "--setting-sources",
    "",
    ...(input.settingsPath ? ["--settings", input.settingsPath] : []),
    "--tools",
    input.builtIn.join(","),
    "--allowedTools",
    [...input.servers.map((s) => `mcp__${s}`), ...(input.exactTools ?? []), ...input.builtIn].join(
      ",",
    ),
    "--disable-slash-commands",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    "--append-system-prompt-file",
    input.promptPath,
    ...(input.model ? ["--model", input.model] : []),
  ];
}
