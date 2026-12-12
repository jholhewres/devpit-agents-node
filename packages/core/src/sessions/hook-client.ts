import { isAbsolute, join } from "node:path";
import { writePrivateFile } from "../files.ts";

/** The fields of a tool call's input the node classifies a permission request by. */
const REQUEST_FIELDS = ["command", "file_path", "notebook_path", "path", "pattern"];
/** Past this, a field is not sent at all: a cut command would read as less than it is. */
const REQUEST_FIELD_MAX = 32_000;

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
  };
}

/**
 * What `devpit-node hook <event>` does inside a session: forwards the hook's
 * input (only the fields the node uses) to the node with the session token.
 * It never fails the CLI: any problem is ignored.
 */
export async function postHook(
  env: Record<string, string | undefined>,
  event: string,
  input: string,
): Promise<void> {
  // The node's private socket: a hook never sends the token over TCP.
  const socket = env.DEVPIT_NODE_SOCKET ?? "";
  const id = env.DEVPIT_SESSION_ID ?? "";
  const token = env.DEVPIT_SESSION_TOKEN ?? "";
  if (
    !isAbsolute(socket) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    !token ||
    !/^[A-Za-z]{1,32}$/.test(event)
  )
    return;
  let body: Record<string, unknown> = {};
  try {
    const data = JSON.parse(input.slice(0, 1_000_000)) as Record<string, unknown>;
    for (const key of ["transcript_path", "message", "hook_event_name", "notification_type"]) {
      if (typeof data[key] === "string") body[key] = data[key];
    }
    if (event === "PermissionRequest") Object.assign(body, requestOf(data));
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
  try {
    const response = await fetch(`http://localhost/hooks/${id}/${event}`, {
      unix: socket,
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return;
  } catch {
    // The node may be restarting; the session goes on.
  }
  // A missed request is stale by the time a node reads it: its prompt reads as `other`.
  if (event !== "PermissionRequest") await keepMissed(env.DEVPIT_SESSION_DIR, event, body);
}

/** The last hook no node took, for the node that takes the session back after a restart. */
async function keepMissed(
  dir: string | undefined,
  event: string,
  body: Record<string, unknown>,
): Promise<void> {
  if (!dir || !isAbsolute(dir)) return;
  const message = typeof body.message === "string" ? body.message.slice(0, 4000) : undefined;
  await writePrivateFile(
    join(dir, "hook-missed.json"),
    JSON.stringify({
      event,
      ...(message ? { message } : {}),
      ...(body.background ? { background: body.background } : {}),
    }),
  ).catch(() => {});
}
