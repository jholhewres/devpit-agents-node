import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

export { IN_TRAY, startAtLogin, startsAtLogin } from "../../../packages/core/src/at-login.ts";

/** Whether the desktop shows tray icons: GNOME does only with an extension. */
export async function hasTray(env: Env): Promise<boolean> {
  const ran = Bun.spawn(
    ["gdbus", "call", "--session", "--dest", "org.freedesktop.DBus"].concat([
      "--object-path",
      "/org/freedesktop/DBus",
      "--method",
      "org.freedesktop.DBus.NameHasOwner",
      "org.kde.StatusNotifierWatcher",
    ]),
    { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  return (await new Response(ran.stdout).text()).includes("true");
}

/** Tells it under the app's own name and icon; false where the desktop did not take it. */
export async function notify(env: Env, title: string, body: string): Promise<boolean> {
  try {
    const ran = Bun.spawn(
      [
        ...["gdbus", "call", "--session", "--timeout", "5"],
        ...["--dest", "org.freedesktop.Notifications"],
        ...["--object-path", "/org/freedesktop/Notifications"],
        ...["--method", "org.freedesktop.Notifications.Notify"],
        ...['"devpit Agents"', "uint32 0", '"devpit-agents"'],
        ...[JSON.stringify(title), JSON.stringify(body)],
        // Tied to the app, GNOME would take it back at once: when who sent it, `gdbus`, ends.
        ...["@as []", "@a{sv} {}", "int32 -1"],
      ],
      { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    return (await ran.exited) === 0;
  } catch {
    return false;
  }
}

/** Kept for as long as the app runs: one let go of stops answering. */
const held: unknown[] = [];

/**
 * Makes this the only app of the account's: false when another one runs, which
 * is then asked to show its window.
 */
export async function onlyOne(env: Env, show: () => void): Promise<boolean> {
  // Of this account alone, as the system makes it.
  const dir = env.XDG_RUNTIME_DIR;
  if (!dir) return true;
  const path = join(dir, `devpit-agents-${env.DEVPIT_AGENTS_ENV || "prod"}.sock`);
  try {
    const asked = await Bun.connect({ unix: path, socket: { data() {} } });
    asked.end();
    return false;
  } catch (error) {
    // One that answers and closes is there all the same; nobody is behind any other name.
    if ((error as NodeJS.ErrnoException).code === "ECONNRESET") return false;
    rmSync(path, { force: true });
  }
  held.push(Bun.listen({ unix: path, socket: { data() {}, open: () => show() } }));
  chmodSync(path, 0o600);
  return true;
}

/** Links of the page the browser opens: the web's, or a devpit Agents run on this computer. */
export function external(detail: unknown): string | undefined {
  const given =
    typeof detail === "string"
      ? detail
      : detail && typeof detail === "object" && "url" in detail
        ? detail.url
        : undefined;
  const url = typeof given === "string" ? URL.parse(given) : null;
  if (!url || url.username || url.password) return undefined;
  const here = url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname);
  // What opens it may be a shell's command: nothing in it is one's own sign.
  const plain = url.href.replace(/[$`"'\\]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  return url.protocol === "https:" || here ? plain : undefined;
}
