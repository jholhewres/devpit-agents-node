import { statSync } from "node:fs";
import { appendFile, mkdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { exec, type NodeEnv } from "@devpit/node-core";
import { awake } from "./awake.ts";
import type { CommandContext } from "./context.ts";

/** What macOS knows this node's service by. */
export const labelOf = (which: NodeEnv): string =>
  `app.devpit.agents-node${which === "prod" ? "" : `.${which}`}`;

const homeOf = (ctx: CommandContext) => ctx.env.HOME || homedir();

export const plistPath = (ctx: CommandContext, which: NodeEnv): string =>
  join(homeOf(ctx), "Library", "LaunchAgents", `${labelOf(which)}.plist`);

/** launchd keeps no log of its own: what the node says goes here. */
export const logPath = (ctx: CommandContext, which: NodeEnv): string =>
  join(homeOf(ctx), "Library", "Logs", `devpit-node${which === "prod" ? "" : `-${which}`}.log`);

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
const text = (value: string): string =>
  `<string>${value.replace(/[&<>]/g, (c) => ESCAPES[c] ?? c)}</string>`;

const PLAIN: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };

/** The environment a login agent's file gives its node, as `launchAgent` wrote it. */
export function agentEnv(file: string): Record<string, string> {
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(file)?.[1] ?? "";
  const pairs = dict.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g);
  return Object.fromEntries(
    [...pairs].map(([, key = "", value = ""]) => [
      key,
      value.replace(/&(?:amp|lt|gt);/g, (c) => PLAIN[c] ?? c),
    ]),
  );
}

/**
 * The login agent. `AbandonProcessGroup`: a stop ends the node alone, never
 * its tmux server, so sessions outlive a restart. It is always started again.
 * `Interactive`: the sessions it starts are not slowed down as background work.
 */
export function launchAgent(
  command: string[],
  env: Record<string, string>,
  options: { which: NodeEnv; log: string },
): string {
  const entries = Object.entries(env).map(([k, v]) => `    <key>${k}</key>\n    ${text(v)}`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${text(labelOf(options.which))}
  <key>ProgramArguments</key>
  <array>
${command.map((part) => `    ${text(part)}`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${entries.join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  ${text(options.log)}
  <key>StandardErrorPath</key>
  ${text(options.log)}
</dict>
</plist>
`;
}

const launchctl = (ctx: CommandContext, ...args: string[]) =>
  exec(["launchctl", ...args], { env: ctx.env, timeoutMs: 30_000 });

/** The session of who is logged in to this Mac, where a login agent lives. */
const domain = () => `gui/${process.getuid?.() ?? 0}`;

export type AgentState = { active: string; runs: number; lastExit?: string };

/** What launchd says of the agent, in systemd's words. */
export function parseAgent(said: string): AgentState {
  // Only the agent's own lines: what is under it is indented further.
  const value = (key: string) => new RegExp(`^\\t${key} = (.+)$`, "m").exec(said)?.[1];
  const state = value("state");
  const lastExit = value("last exit code");
  return {
    active: state === "running" ? "active" : state ? "activating" : "unknown",
    runs: Number(value("runs")) || 0,
    ...(lastExit ? { lastExit } : {}),
  };
}

/** Undefined when launchd has not loaded it. */
export async function agentState(
  ctx: CommandContext,
  which: NodeEnv,
): Promise<AgentState | undefined> {
  const said = await launchctl(ctx, "print", `${domain()}/${labelOf(which)}`).catch(
    () => undefined,
  );
  return said?.code === 0 ? parseAgent(said.stdout) : undefined;
}

/** Polls until `done`; false past `ms`. */
async function until(done: () => Promise<boolean>, ms: number): Promise<boolean> {
  for (const waited = awake(); ; ) {
    if (await done()) return true;
    if (waited() > ms) return false;
    await Bun.sleep(250);
  }
}

/** Takes the agent out of launchd and waits for its process to end; false when it did not. */
async function unload(ctx: CommandContext, which: NodeEnv): Promise<boolean> {
  await launchctl(ctx, "bootout", `${domain()}/${labelOf(which)}`);
  return until(async () => (await agentState(ctx, which)) === undefined, 70_000);
}

/** Writes the agent and starts it; why it did not start, when it did not. */
export async function loadAgent(
  ctx: CommandContext,
  which: NodeEnv,
  plist: string,
  autostart = true,
): Promise<string | undefined> {
  const path = plistPath(ctx, which);
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dirname(logPath(ctx, which)), { recursive: true });
  // Its lines name folders and sessions: for this account only.
  await appendFile(logPath(ctx, which), "", { mode: 0o600 });
  if ((await agentState(ctx, which)) && !(await unload(ctx, which)))
    return "the one that runs did not stop";
  await writeFile(path, plist, { mode: 0o644 });
  return load(ctx, which, autostart);
}

async function load(
  ctx: CommandContext,
  which: NodeEnv,
  autostart: boolean,
): Promise<string | undefined> {
  const path = plistPath(ctx, which);
  // One turned off does not load.
  await turn(ctx, which, true);
  let why = "";
  // launchd may refuse for a moment what it has just let go of.
  const loaded = await until(async () => {
    const said = await launchctl(ctx, "bootstrap", domain(), path);
    why = said.stderr.trim() || `exit ${said.code}`;
    return said.code === 0;
  }, 10_000);
  // What runs goes on: it is the next log in that does not start it.
  if (!autostart) await turn(ctx, which, false);
  return loaded ? undefined : why;
}

/** Whether a log in starts the agent. */
export const turn = async (ctx: CommandContext, which: NodeEnv, on: boolean): Promise<boolean> =>
  (await launchctl(ctx, on ? "enable" : "disable", `${domain()}/${labelOf(which)}`)).code === 0;

/** Whether the operator turned it off: launchd says `=> disabled`, or `=> true` before macOS 13. */
export async function turnedOff(ctx: CommandContext, which: NodeEnv): Promise<boolean> {
  const said = await launchctl(ctx, "print-disabled", domain()).catch(() => undefined);
  return (said?.stdout ?? "")
    .split("\n")
    .some(
      (line) => line.includes(`"${labelOf(which)}"`) && /=>\s*(?:disabled|true)\s*$/.test(line),
    );
}

/** Starts an installed agent that is not loaded. */
export const startAgent = async (ctx: CommandContext, which: NodeEnv): Promise<boolean> =>
  (await agentState(ctx, which)) !== undefined ||
  (await load(ctx, which, !(await turnedOff(ctx, which)))) === undefined;

/** Stops it until it is started, or until the next log in. */
export const stopAgent = async (ctx: CommandContext, which: NodeEnv): Promise<boolean> =>
  (await agentState(ctx, which)) === undefined || (await unload(ctx, which));

/** False, with its file left, when it did not stop. */
export async function removeAgent(ctx: CommandContext, which: NodeEnv): Promise<boolean> {
  if ((await agentState(ctx, which)) && !(await unload(ctx, which))) return false;
  await rm(plistPath(ctx, which), { force: true });
  return true;
}

/** Asks the node to end, as a stop of the service does; launchd starts it again. */
export async function restartAgent(ctx: CommandContext, which: NodeEnv): Promise<boolean> {
  const before = await agentState(ctx, which);
  if (!before) return false;
  const target = `${domain()}/${labelOf(which)}`;
  if (before.active === "active") await launchctl(ctx, "kill", "SIGTERM", target);
  else await launchctl(ctx, "kickstart", target);
  // Counted as of its new start, so that a later one shows that it did not stay up.
  const again = async () => ((await agentState(ctx, which))?.runs ?? 0) > before.runs;
  if (await until(again, 70_000)) return true;
  // It does not end when asked: systemd would kill it too.
  await launchctl(ctx, "kickstart", "-k", target);
  return until(again, 20_000);
}

/**
 * What a Mac's service finds programs in besides: Homebrew may be installed
 * after the node. One that is another account's would run its programs as this one.
 */
export const brew = (): string[] =>
  ["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => {
    const owner = statSync(dir, { throwIfNoEntry: false })?.uid;
    return owner === undefined || owner === 0 || owner === process.getuid?.();
  });

const MAX_LOG = 20 * 1024 * 1024;

/** Nothing else empties the log: at a start, one grown too large begins again. */
export async function trimLog(path: string): Promise<void> {
  const size = await stat(path).then(
    (info) => info.size,
    () => 0,
  );
  if (size > MAX_LOG) await truncate(path).catch(() => {});
}
