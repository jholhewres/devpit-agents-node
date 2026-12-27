import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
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
