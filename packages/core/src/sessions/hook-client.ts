import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { writePrivateFile } from "../files.ts";
import { type Barred, FOLDERS, keptIn } from "./guard.ts";
import { deletes } from "./mcp-deletes.ts";
import {
  isBrought,
  isKnownRead,
  mayReadUnasked,
  readsOnly,
  serversOf,
  unaskedTools,
} from "./mcp-reads.ts";

/** The fields of a tool call's input the node classifies a permission request by. */
const REQUEST_FIELDS = ["command", "file_path", "notebook_path", "path", "pattern"];
/** Past this, a field is not sent at all: a cut command would read as less than it is. */
const REQUEST_FIELD_MAX = 32_000;

/** Past these, a text of the call is shown in part, and a call with too many is not shown. */
const SHOWN_TEXT_MAX = 64_000;
const SHOWN_MAX = 400_000;

/** The start of a long text, cut after a whole word, so no secret is left in part. */
function wholeWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const part = text.slice(0, max);
  const end = part.search(/\s\S*$/);
  return end < 0 ? part : part.slice(0, end + 1);
}

/** Every argument of a call, for the operator to read and never to classify it by. */
function shownOf(input: object): { shown?: unknown; shown_cut?: true } {
  let cut = false;
  const shown = JSON.stringify(input, (_, value) => {
    if (typeof value !== "string" || value.length <= SHOWN_TEXT_MAX) return value;
    cut = true;
    return wholeWords(value, SHOWN_TEXT_MAX);
  });
  return {
    ...(shown.length <= SHOWN_MAX ? { shown: JSON.parse(shown) as unknown } : {}),
    ...(cut || shown.length > SHOWN_MAX ? { shown_cut: true } : {}),
  };
}

/** A PermissionRequest's tool, folder and input fields; nothing when any of them is unusable. */
function requestOf(data: Record<string, unknown>): Record<string, unknown> {
  const input = data.tool_input;
  if (typeof data.tool_name !== "string" || typeof data.cwd !== "string") return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) return {};
  const fields: Record<string, string> = {};
  for (const key of REQUEST_FIELDS) {
    const value = (input as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > REQUEST_FIELD_MAX) return {};
    fields[key] = value;
  }
  return {
    tool_name: data.tool_name.slice(0, 128),
    cwd: data.cwd.slice(0, 4096),
    tool_input: fields,
    ...shownOf(input),
  };
}

/** The tool that ended and the file it was given, and nothing of what it read or wrote. */
function touchedOf(input: string): { tool: string; path: string } | undefined {
  try {
    const { tool_name: tool, tool_input: given } = JSON.parse(input) as Record<string, unknown>;
    const { file_path, notebook_path } = (given ?? {}) as Record<string, unknown>;
    const path = file_path ?? notebook_path;
    if (typeof tool === "string" && typeof path === "string") return { tool, path };
  } catch {
    // Nothing to tell.
  }
  return undefined;
}

/** Past this, a form's text is told in part: it is then answered at the terminal. */
const FORM_TEXT_MAX = 7500;

/** The form an MCP server asks for: its text, and its field when that is one yes or no. */
function formOf(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data.mcp_server_name !== "string" || typeof data.message !== "string") return {};
  const schema = data.requested_schema as { properties?: unknown } | undefined;
  const fields = Object.entries(
    schema?.properties && typeof schema.properties === "object" ? schema.properties : {},
  );
  const [name, field] = (fields[0] ?? []) as [string?, Record<string, unknown>?];
  const title = typeof field?.title === "string" ? field.title : name;
  const description = typeof field?.description === "string" ? field.description : "";
  const yesOrNo = fields.length === 1 && field?.type === "boolean" && title;
  return {
    server: data.mcp_server_name.slice(0, 200),
    message: wholeWords(data.message, FORM_TEXT_MAX),
    // A page to open, or a schema that says nothing, is no form without fields.
    fields: data.mode === "form" && schema?.properties ? fields.length : -1,
    ...(yesOrNo && title.length <= 200
      ? { field: { title, description: wholeWords(description, 3500) } }
      : {}),
    ...(data.message.length > FORM_TEXT_MAX || description.length > 3500 ? { cut: true } : {}),
  };
}

/**
 * What `devpit-node hook <event>` does inside a session: forwards the hook's
 * input (only the fields the node uses) to the node with the session token.
 * It never fails the CLI: any problem is ignored. Answers what the node has the
 * operator told there, if anything.
 */
export async function postHook(
  env: Record<string, string | undefined>,
  event: string,
  input: string,
): Promise<string | undefined> {
  const to = nodeOf(env);
  if (!to || !/^[A-Za-z]{1,32}$/.test(event)) return;
  let body: Record<string, unknown> = {};
  if (event === "PostToolUse") {
    const touched = touchedOf(input);
    if (touched) await post(to, event, touched, 5000);
    return;
  }
  try {
    const data = JSON.parse(input.slice(0, 1_000_000)) as Record<string, unknown>;
    for (const key of ["transcript_path", "message", "hook_event_name", "notification_type"]) {
      if (typeof data[key] === "string") body[key] = data[key];
    }
    // The mode the operator has the session in. A subagent runs in its own, which says nothing of it.
    if (typeof data.permission_mode === "string" && data.agent_id === undefined)
      body.permission_mode = data.permission_mode.slice(0, 64);
    // Why a conversation starts, a compaction among them. A subagent's is not the session's.
    if (event === "SessionStart" && typeof data.source === "string" && data.agent_id === undefined)
      body.source = data.source.slice(0, 64);
    if (event === "StopFailure") {
      // A subagent's: the turn goes on without it.
      if (data.agent_id !== undefined) return;
      body.failed = failureOf(data);
    }
    if (event === "NextCall" && data.agent_id !== undefined) body.subagent = true;
    if (event === "PermissionRequest") Object.assign(body, requestOf(data));
    if (event === "Elicitation") body = formOf(data);
    // Idle at its prompt, it may still wait on work of its own that will wake it.
    if (event === "Stop") {
      const pending = [data.background_tasks, data.session_crons]
        .map((list) => (Array.isArray(list) ? list.length : 0))
        .reduce((a, b) => a + b, 0);
      if (pending) body.background = pending;
    }
  } catch {
    body = {};
  }
  const taken = await post(to, event, body, 5000);
  if (taken) {
    const { notice } = (await taken.json().catch(() => ({}))) as { notice?: unknown };
    return typeof notice === "string" ? notice : undefined;
  }
  // A missed request is stale by the time a node reads it: its prompt reads as `other`.
  if (event !== "PermissionRequest" && event !== "NextCall" && event !== "Elicitation")
    await keepMissed(env.DEVPIT_MISSED_DIR ?? env.DEVPIT_SESSION_DIR, event, body);
}

const decided = (
  permissionDecision: "allow" | "ask" | "deny",
  permissionDecisionReason: string,
) => ({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision,
    permissionDecisionReason,
  },
});

/** The answer that keeps a tool call from running, and tells the session why. */
export const heldBack = (reason: string) => decided("deny", reason);

/** Longer than the node waits for the cloud, and well inside what the CLI gives its hook. */
const CONNECTOR_MS = 30_000;

/**
 * What `devpit-node hook Connector <config>` answers in a turn before a tool of the CLI's own
 * servers runs: the node's word, reached with what the turn's own MCP config has. Anything
 * short of a clear yes, or of leaving it to the CLI's rules, is a no: a late or broken hook would leave it to the CLI's rules.
 */
export async function askConnector(config: string, stdin: string): Promise<object | undefined> {
  try {
    const { devpit } = (
      JSON.parse(readFileSync(config, "utf8")) as {
        mcpServers: { devpit: { url: string; headers: Record<string, string> } };
      }
    ).mcpServers;
    const call = JSON.parse(stdin) as {
      tool_name?: unknown;
      tool_input?: unknown;
      mcp_server?: { name?: unknown };
    };
    const server = call.mcp_server?.name;
    const response = await fetch(new URL("/connector", devpit.url), {
      method: "POST",
      headers: { ...devpit.headers, "content-type": "application/json" },
      body: JSON.stringify({
        tool: call.tool_name,
        ...(typeof server === "string" ? { server } : {}),
        args: call.tool_input ?? {},
      }),
      signal: AbortSignal.timeout(CONNECTOR_MS),
    });
    const { allow, reason, byRules } = (await response.json()) as Record<string, unknown>;
    if (response.ok && byRules === true && allow === false) return undefined;
    if (response.ok && typeof reason === "string")
      return decided(allow === true ? "allow" : "deny", reason);
  } catch {
    // Said below.
  }
  return decided("deny", "devpit Agents could not check this call, so it did not run.");
}

/**
 * What `devpit-node hook ConnectorWrite <given>...` answers in a session whose agent asks
 * before it writes with the CLI's own servers, at any level: it asks unless the tool's name
 * says plainly that it reads, a person let it run unasked on this computer, or it is a known
 * read of a server found to be itself. Nothing for the servers the node gives the session.
 * What it goes by is in the session's own folder, `dir`, so it holds for one that is open too.
 * As `ConnectorDelete` it asks only about what deletes, whatever the agent's level.
 */
export function asksConnector(
  stdin: string,
  given: string[],
  dir?: string,
  only?: "deletes",
): object | undefined {
  let tool: unknown;
  let input: unknown;
  try {
    ({ tool_name: tool, tool_input: input } = JSON.parse(stdin) as Record<string, unknown>);
  } catch {
    // Asked below.
  }
  if (typeof tool === "string") {
    if (!tool.startsWith("mcp__")) return undefined;
    const own = given
      .map((name) => `mcp__${name}__`)
      .filter((prefix) => tool.startsWith(prefix))
      .map((prefix) => tool.slice(prefix.length));
    if (own.some((rest) => !rest.startsWith("_") && !rest.includes("__"))) return undefined;
    // What is behind the server's name, wherever that ends.
    const named = tool.slice(tool.indexOf("__", "mcp__".length) + 2);
    if (deletes(named, input))
      return decided("ask", "devpit Agents: what deletes with a connector always asks.");
    if (only) return undefined;
    // With one more `__` it is not known where the server's name ends: in doubt it asks.
    const [, name = "", ...more] = tool.slice("mcp__".length).split("__");
    if (!more.length && readsOnly(name)) return undefined;
    const { folder, brought, readers, mcpReads } = dir ? keptIn(join(dir, FOLDERS)) : {};
    const known =
      isKnownRead(tool, input, readers ?? []) ||
      (mcpReads !== undefined && mayReadUnasked(tool, unaskedTools(mcpReads)));
    // One the folder brings may pass for the person's own: that one asks.
    if (known && folder && brought && !isBrought(tool, [...brought, ...serversOf(folder)]))
      return undefined;
  }
  return decided("ask", "devpit Agents: this agent asks before it writes with a connector.");
}

/** Tells the node's log what the session's guard held back. The call waits for it a moment at most. */
export async function postBarred(
  env: Record<string, string | undefined>,
  barred: Barred,
): Promise<void> {
  const to = nodeOf(env);
  if (to) await post(to, "PreToolUse", barred, 1000);
}

/**
 * Why Claude Code ended a turn by itself, as a code: what its API said stays here.
 * It calls both the account's limit and too many requests at once `rate_limit`,
 * and shows only the second as an API error.
 */
function failureOf(data: Record<string, unknown>): "usage_limit" | "api_error" {
  if (data.error === "billing_error") return "usage_limit";
  const said = String(data.last_assistant_message ?? "");
  return data.error === "rate_limit" && !said.startsWith("API Error") ? "usage_limit" : "api_error";
}

type Node = { socket: string; id: string; token: string };

/** The node a session's hooks tell, on its private socket: the token never goes over TCP. */
function nodeOf(env: Record<string, string | undefined>): Node | undefined {
  const socket = env.DEVPIT_NODE_SOCKET ?? "";
  const id = env.DEVPIT_SESSION_ID ?? "";
  const token = env.DEVPIT_SESSION_TOKEN ?? "";
  return isAbsolute(socket) && /^[A-Za-z0-9_-]{1,128}$/.test(id) && token
    ? { socket, id, token }
    : undefined;
}

/** Nothing when no node took it: it may be restarting, and the session goes on. */
async function post({ socket, id, token }: Node, event: string, body: object, ms: number) {
  try {
    const response = await fetch(`http://localhost/hooks/${id}/${event}`, {
      unix: socket,
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    return response.ok ? response : undefined;
  } catch {
    return undefined;
  }
}

/** The last hook no node took, for the node that takes the session back after a restart. */
async function keepMissed(
  dir: string | undefined,
  event: string,
  body: Record<string, unknown>,
): Promise<void> {
  if (!dir || !isAbsolute(dir)) return;
  const message = typeof body.message === "string" ? wholeWords(body.message, 4000) : undefined;
  await writePrivateFile(
    join(dir, "hook-missed.json"),
    JSON.stringify({
      event,
      ...(message ? { message } : {}),
      ...(body.failed ? { failed: body.failed } : {}),
      ...(body.background ? { background: body.background } : {}),
    }),
  ).catch(() => {});
}
