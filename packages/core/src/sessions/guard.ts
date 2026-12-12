import { isAbsolute, join } from "node:path";
import type { PermissionLevel } from "@devpit/protocol";
import { DEVPIT_MCP_NAME } from "@devpit/protocol/name";
import { tryCanonical, within } from "../canonical.ts";

/**
 * The levels the guard holds. At `auto` and `full` the CLI decides alone: the
 * operator's own rules cannot loosen what is already unasked.
 */
export const GUARDED: readonly PermissionLevel[] = ["read-only", "ask", "default"];

/** Why a call is asked about, as a code: what the operator's screen says it with. */
export type GuardRule = "command" | "edit" | "outside_folder" | "web" | "other_server" | "tool";

export type GuardDecision = { decision: "ask" | "deny"; reason: string; rule?: GuardRule };

/** What Claude Code's PreToolUse hook gets on stdin, as far as the guard reads it. */
export type GuardInput = {
  level: PermissionLevel;
  /** The session's folder, resolved. */
  folder: string;
  tool: string;
  toolInput: Record<string, unknown>;
  /** The CLI's working folder for this call. */
  cwd: string;
  /** The session's connections servers: the node itself holds their calls to an approval. */
  connections?: string[];
};

const READS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const WEB = new Set(["WebFetch", "WebSearch"]);
/**
 * Claude Code's own tools that touch neither files nor programs: plans, its
 * task list, a background task's output or stop, and subagents, whose own
 * calls come back through this guard.
 */
const QUIET = new Set([
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "TaskOutput",
  "TaskStop",
  "BashOutput",
  "KillShell",
  "KillBash",
  "EnterPlanMode",
  "ExitPlanMode",
  "Agent",
  "Task",
  "ToolSearch",
  "AskUserQuestion",
]);

/** Commands that only read, when every path they name lies in the folder. */
const READ_ONLY = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "tree",
  "stat",
  "file",
  "du",
  "echo",
  "which",
  "basename",
  "dirname",
  "realpath",
  "find",
  "git",
]);
const GIT_READS = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame"]);
/** Flags that make a read-only command write, run a command or read a file it names. */
const WRITING_FLAGS =
  /^(-exec|-execdir|-ok|-okdir|-delete|-fprint|-fprint0|-fprintf|-fls|--pre|--pre-glob|--output)(=|$)/;
/**
 * Per command, flags that write a file or run a program, short ones also inside
 * a flag group (`tree -ao x` is `tree -a -o x`).
 */
const COMMAND_WRITES: Record<string, RegExp> = {
  rg: /^--(?:hostname-bin|pre|pre-glob)(?:=|$)/,
  tree: /^-[^-]*[oR]|^--output(?:=|$)/,
  file: /^-[^-]*C|^--compile$/,
};
/** Anything that chains, substitutes, redirects or expands: such a command is never read-only here. */
const SHELL = /[;&|`$<>(){}\\~\n\r*?[\]!#]/;

const outside = (what: string): GuardDecision => ({
  decision: "ask",
  rule: "outside_folder",
  reason: `devpit Agents: ${what} reaches outside the session's folder, so the agent's level asks.`,
});

/** Whether `path` (relative to `cwd`) resolves inside `folder`, links followed. */
export function inside(path: string, cwd: string, folder: string): boolean {
  if (path.startsWith("~")) return false;
  const real = tryCanonical(isAbsolute(path) ? path : join(cwd, path));
  return real !== undefined && within(real, folder);
}

/** The folder part of a glob pattern: its segments before the first one with a wildcard. */
function globBase(pattern: string): string {
  const segments = pattern.split("/");
  const fixed = segments.findIndex((s) => /[*?[{]/.test(s));
  const base = (fixed < 0 ? segments : segments.slice(0, fixed)).join("/");
  return base || (pattern.startsWith("/") ? "/" : ".");
}

/**
 * The words of a plain command line, as the shell joins them: quoted and bare
 * pieces with no space between are one word (`'-'exec` is `-exec`). Anything
 * shell-like is refused, and so is a line break or any other control
 * character: a second line is a second command.
 */
export function words(command: string): string[] | undefined {
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(command.replaceAll("\t", " "))) return undefined;
  const out: string[] = [];
  const piece = /([ \t]+)|'([^']*)'|"([^"]*)"|([^ \t'"]+)/y;
  let word: string | undefined;
  for (let at = 0; at < command.length; at = piece.lastIndex) {
    piece.lastIndex = at;
    const m = piece.exec(command);
    // An unclosed quote.
    if (!m) return undefined;
    if (m[1] !== undefined) {
      if (word !== undefined) out.push(word);
      word = undefined;
      continue;
    }
    if (m[3] !== undefined && /[$`\\]/.test(m[3])) return undefined;
    if (m[4] !== undefined && SHELL.test(m[4])) return undefined;
    word = (word ?? "") + (m[2] ?? m[3] ?? m[4] ?? "");
  }
  if (word !== undefined) out.push(word);
  return out.length ? out : undefined;
}

/** Whether a command only reads inside the folder, as far as a plain reading can tell. */
export function readsInside(command: string, cwd: string, folder: string): boolean {
  if (!inside(".", cwd, folder)) return false;
  const argv = words(command.trim());
  const [name, ...args] = argv ?? [];
  if (!name || !READ_ONLY.has(name)) return false;
  if (name === "git" && !GIT_READS.has(args.shift() ?? "")) return false;
  const writes = COMMAND_WRITES[name];
  if (writes && args.some((a) => writes.test(a))) return false;
  for (const arg of args) {
    if (arg.startsWith("-")) {
      if (WRITING_FLAGS.test(arg)) return false;
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : "";
      // A short flag with its value attached (-f/etc/x) is not read apart.
      if (value ? !inside(value, cwd, folder) : arg.includes("/")) return false;
      continue;
    }
    if (!inside(arg, cwd, folder)) return false;
  }
  return true;
}

/**
 * Holds a session to its agent's level when the operator's own settings load:
 * their allow rules, or a repository's, would otherwise run unasked what the
 * level asks about. Returns the decision for Claude Code's PreToolUse hook, or
 * nothing when the CLI's own handling at that level already holds.
 */
export function guard(input: GuardInput): GuardDecision | undefined {
  const { level, folder, tool, toolInput, cwd } = input;
  if (!GUARDED.includes(level)) return undefined;
  const text = (key: string) =>
    typeof toolInput[key] === "string" ? (toolInput[key] as string) : undefined;
  const own = [DEVPIT_MCP_NAME, ...(input.connections ?? [])];
  // After the server's name, a `_` or another `__` may belong to a name that begins like it:
  // `mcp__devpit__x__read` to `devpit__x`, and `mcp__devpit___read` to `devpit_` or `devpit.`.
  const rest = own
    .filter((name) => tool.startsWith(`mcp__${name}__`))
    .map((name) => tool.slice(`mcp__${name}__`.length));
  if (rest.some((name) => !name.startsWith("_") && !name.includes("__"))) return undefined;
  if (tool.startsWith("mcp__"))
    return {
      decision: "ask",
      rule: "other_server",
      reason: `devpit Agents: ${tool} is another MCP server's tool, so the agent's level asks.`,
    };
  if (WEB.has(tool))
    return {
      decision: "ask",
      rule: "web",
      reason: `devpit Agents: ${tool} goes to the web, so the agent's level asks.`,
    };
  if (READS.has(tool)) {
    const paths = [text("file_path"), text("notebook_path"), text("path")].filter(
      (p): p is string => p !== undefined,
    );
    const pattern = text("pattern");
    if (tool === "Glob" && pattern !== undefined) paths.push(globBase(pattern));
    if (!paths.length) paths.push(".");
    return paths.every((p) => inside(p, cwd, folder)) ? undefined : outside(`${tool}`);
  }
  if (EDITS.has(tool)) {
    if (level === "read-only")
      return { decision: "deny", reason: "devpit Agents: this agent's level is read-only." };
    if (level === "ask")
      return {
        decision: "ask",
        rule: "edit",
        reason: `devpit Agents: the agent's level asks before ${tool}.`,
      };
    const path = text("file_path") ?? text("notebook_path");
    return path !== undefined && inside(path, cwd, folder) ? undefined : outside(tool);
  }
  if (tool === "Bash") {
    const command = text("command") ?? "";
    return readsInside(command, cwd, folder)
      ? undefined
      : {
          decision: "ask",
          rule: "command",
          reason: "devpit Agents: the agent's level asks before this command.",
        };
  }
  if (QUIET.has(tool)) return undefined;
  // Any other tool may run a command (Monitor does, under the Bash allow rules;
  // a skill may too) or reach outside: a tool the node does not know is asked.
  return {
    decision: "ask",
    rule: "tool",
    reason: `devpit Agents: ${summary(tool)} is a tool the agent's level asks before.`,
  };
}

/** A tool's name for a reason line: short, with no control character. */
const summary = (tool: string) => tool.replace(/[^\w.:-]/g, "").slice(0, 64) || "this";

/** The PreToolUse hook's answer: on input it cannot read, it asks. */
export function guardHook(
  level: string,
  folder: string,
  stdin: string,
  connections: string[] = [],
): { hookSpecificOutput: Record<string, string> } | undefined {
  let decided: GuardDecision | undefined;
  try {
    const body = JSON.parse(stdin) as {
      tool_name?: unknown;
      tool_input?: unknown;
      cwd?: unknown;
    };
    const known = GUARDED.find((l) => l === level);
    const root = isAbsolute(folder) ? tryCanonical(folder) : undefined;
    if (!known || !root || typeof body.tool_name !== "string") throw new Error("unreadable");
    decided = guard({
      level: known,
      folder: root,
      tool: body.tool_name,
      toolInput:
        body.tool_input && typeof body.tool_input === "object"
          ? (body.tool_input as Record<string, unknown>)
          : {},
      cwd: typeof body.cwd === "string" && isAbsolute(body.cwd) ? body.cwd : root,
      connections,
    });
  } catch {
    decided = { decision: "ask", reason: "devpit Agents could not read this call, so it asks." };
  }
  if (!decided) return undefined;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decided.decision,
      permissionDecisionReason: decided.reason,
    },
  };
}
