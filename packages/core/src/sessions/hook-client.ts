import { isAbsolute, join } from "node:path";
import { writePrivateFile } from "../files.ts";

const LOCAL = /^http:\/\/127\.0\.0\.1:\d{1,5}\/hooks$/;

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
  const url = env.DEVPIT_HOOK_URL ?? "";
  const id = env.DEVPIT_SESSION_ID ?? "";
  const token = env.DEVPIT_SESSION_TOKEN ?? "";
  if (
    !LOCAL.test(url) ||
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
  } catch {
    body = {};
  }
  try {
    const response = await fetch(`${url}/${id}/${event}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return;
  } catch {
    // The node may be restarting; the session goes on.
  }
  await keepMissed(env.DEVPIT_SESSION_DIR, event, body);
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
    JSON.stringify({ event, ...(message ? { message } : {}) }),
  ).catch(() => {});
}
