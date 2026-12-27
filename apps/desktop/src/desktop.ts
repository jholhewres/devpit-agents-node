import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

/** What the app is started with at a log in: in the tray, with no window. */
export const IN_TRAY = "DEVPIT_AGENTS_IN_TRAY";

/** The desktop starts what is in this folder at a log in. */
const entry = (env: Env) =>
  join(
    env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"),
    "autostart",
    "devpit-agents.desktop",
  );

/** Whether the desktop starts the app at a log in. */
export const startsAtLogin = (env: Env): boolean => existsSync(entry(env));

/** Has the desktop start the app at a log in, as the node itself starts, or not. */
export function startAtLogin(env: Env, on: boolean, command = "devpit-agents"): void {
  const file = entry(env);
  if (!on) rmSync(file, { force: true });
  if (!on || existsSync(file)) return;
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(
    file,
    `[Desktop Entry]\nType=Application\nName=devpit Agents\nExec=env ${IN_TRAY}=1 ${command}\nX-GNOME-Autostart-enabled=true\n`,
  );
}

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
  return url.protocol === "https:" || here ? url.href : undefined;
}
