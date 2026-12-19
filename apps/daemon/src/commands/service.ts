import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { defaultHome, exec, NODE_ENVS, type NodeEnv } from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";
import { inUse, isCompiled, layoutOf, selfCommand, use } from "../install.ts";
import {
  agentState,
  brew,
  labelOf,
  launchAgent,
  loadAgent,
  logPath,
  plistPath,
  removeAgent,
  restartAgent,
} from "../launchd.ts";
import { profileProblem } from "../local-settings.ts";
import { endSessions } from "../pairing.ts";
import {
  endAllFrom,
  entryName,
  installedAt,
  installService,
  logPath as windowsLog,
  removeService,
  restartNode,
  supervise,
  watchedState,
} from "../windows-service.ts";

/** `user`: the operator's own systemd, on a desktop. `system`: a dedicated account, on a server. */
export type Scope = "user" | "system";

/** `run` exits with this when only the operator can fix it, so systemd does not try again. */
export const EXIT_CONFIG = 78;
const SYSTEM_DIR = "/etc/systemd/system";
const SYSTEM_USER = "devpit-node";
const SYSTEM_HOME = "/var/lib/devpit-node";

/**
 * What the service is installed with: systemd, macOS's launchd or the account's
 * own start at logon on Windows; undefined where there is none of them.
 */
export function managerOf(ctx: CommandContext): "systemd" | "launchd" | "windows" | undefined {
  const platform = ctx.env.DEVPIT_NODE_PLATFORM || process.platform;
  if (platform === "linux") return "systemd";
  return platform === "darwin" ? "launchd" : platform === "win32" ? "windows" : undefined;
}

export function unitName(which: NodeEnv): string {
  return which === "prod" ? "devpit-node.service" : `devpit-node-${which}.service`;
}

/** How the operator names this node's environment on the command line. */
export function commandFor(which: NodeEnv): string {
  return which === "prod" ? "devpit-node" : `devpit-node --env ${which}`;
}

/** A control character would end the line and start a directive of its own. */
function hasControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** A quoted unit value; `$` is expanded only in ExecStart=, so only there is it doubled. */
function systemdQuote(value: string, exec = false): string {
  if (hasControl(value)) throw new Error("A service value cannot hold control characters.");
  const quoted = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${exec ? quoted.replace(/\$/g, "$$$$") : quoted}"`;
}

function serviceEnv(ctx: CommandContext): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "LANG", "DEVPIT_NODE_CLOUD"]) {
    const value = ctx.env[key];
    if (value) env[key] = value;
  }
  // The Claude Code login the operator runs the node with: a folder's name, never what it holds.
  const profile = ctx.env.CLAUDE_CONFIG_DIR;
  if (profile && isAbsolute(profile)) env.CLAUDE_CONFIG_DIR = profile;
  // The home this command used, resolved: the service runs from another folder.
  if (ctx.env.DEVPIT_NODE_HOME) env.DEVPIT_NODE_HOME = ctx.paths.home;
  // The service runs from another folder: only absolute, plain PATH entries keep their meaning.
  if (env.PATH) {
    const path = env.PATH.split(":").filter((e) => e.startsWith("/") && !hasControl(e));
    if (path.length) env.PATH = [...new Set(path)].join(":");
    else delete env.PATH;
  }
  return env;
}

/**
 * The unit. `KillMode=process`: a stop or a crash ends the node alone, never
 * its tmux server, so sessions outlive a restart and the node takes them back.
 * `OOMPolicy=continue`: a build a session runs out of memory ends that build,
 * not the node. It is always started again, with no limit on how many times.
 */
export function systemdUnit(
  command: string[],
  env: Record<string, string>,
  options: { which?: NodeEnv; user?: string } = {},
): string {
  const { which = "prod", user } = options;
  if (user !== undefined && !/^[a-z_][a-z0-9_-]{0,31}$/.test(user))
    throw new Error("Not an account name a service can run as.");
  const lines = [
    "[Unit]",
    `Description=devpit Agents node${which === "prod" ? "" : ` (${which})`}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    "Type=simple",
    // Agents on a server never reach root through sudo or a setuid program.
    ...(user ? [`User=${user}`, "NoNewPrivileges=yes"] : []),
    `ExecStart=${command.map((part) => systemdQuote(part, true)).join(" ")}`,
    ...Object.entries(env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`),
    "Restart=always",
    "RestartSec=5",
    `RestartPreventExitStatus=${EXIT_CONFIG}`,
    "KillMode=process",
    "OOMPolicy=continue",
    "",
    "[Install]",
    `WantedBy=${user ? "multi-user.target" : "default.target"}`,
    "",
  ];
  return lines.join("\n");
}

export function unitPath(ctx: CommandContext, scope: Scope, which: NodeEnv): string {
  if (managerOf(ctx) === "launchd") return plistPath(ctx, which);
  if (scope === "system") return join(SYSTEM_DIR, unitName(which));
  const config = ctx.env.XDG_CONFIG_HOME || join(ctx.env.HOME || homedir(), ".config");
  return join(config, "systemd", "user", unitName(which));
}

/** An environment's own home, whichever this command is for. */
const homeOf = (ctx: CommandContext, which: NodeEnv) =>
  which === ctx.nodeEnv ? ctx.paths.home : defaultHome(ctx.env, which);

/** What an installed service runs, and the home it was given: read from its own file. */
export async function serviceFile(
  ctx: CommandContext,
  state: Pick<ServiceState, "scope">,
  which: NodeEnv,
): Promise<{ binary?: string | undefined; home?: string | undefined }> {
  if (managerOf(ctx) === "windows") {
    const home = homeOf(ctx, which);
    return { binary: (await installedAt(home))?.command[0], home };
  }
  let file: string;
  try {
    file = readFileSync(unitPath(ctx, state.scope, which), "utf8");
  } catch {
    return {};
  }
  if (managerOf(ctx) === "launchd") {
    const value = (before: RegExp) =>
      new RegExp(`${before.source}\\s*<string>([^<]+)</string>`)
        .exec(file)?.[1]
        ?.replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
    return {
      binary: value(/<key>ProgramArguments<\/key>\s*<array>/),
      home: value(/<key>DEVPIT_NODE_HOME<\/key>/),
    };
  }
  return {
    binary: /^ExecStart="([^"]+)"/m.exec(file)?.[1],
    home: /^Environment="DEVPIT_NODE_HOME=([^"\\%]+)"$/m.exec(file)?.[1],
  };
}

/** `systemctl` on the scope's own manager. */
const systemctl = (scope: Scope, ...args: string[]) => [
  "systemctl",
  ...(scope === "user" ? ["--user"] : []),
  ...args,
];

/**
 * What root passes to a command it runs as the node's account: agents run as
 * that account too and can read its processes' environment, so never root's own.
 */
export function accountEnv(ctx: CommandContext): Record<string, string> {
  return {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: ctx.env.LANG || "C.UTF-8",
  };
}

/** How the system last saw an installed service's process end. */
export async function lastEnd(
  ctx: CommandContext,
  state: ServiceState,
  which: NodeEnv,
): Promise<string> {
  if (managerOf(ctx) === "launchd")
    return `last exit code ${(await agentState(ctx, which))?.lastExit ?? "unknown"}`;
  if (managerOf(ctx) === "windows") {
    const { lastExit } = await watchedState(homeOf(ctx, which), which);
    return `last exit code ${lastExit ?? "unknown"}`;
  }
  const shown = await exec(
    systemctl(state.scope, "show", state.unit, "-p", "Result", "-p", "ExecMainStatus"),
    { env: ctx.env, timeoutMs: 10_000 },
  ).catch(() => undefined);
  return (shown?.stdout ?? "").trim().replace(/\s+/g, ", ");
}

async function step(ctx: CommandContext, cmd: string[]): Promise<boolean> {
  const result = await exec(cmd, { env: ctx.env, timeoutMs: 30_000 });
  if (result.code !== 0) {
    ctx.err(`\`${cmd.join(" ")}\` failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    return false;
  }
  return true;
}

const isRoot = () => process.getuid?.() === 0;
/** Whether systemd keeps this account's services running with nobody logged in. */
const lingers = (user: string) => existsSync(`/var/lib/systemd/linger/${user}`);

export type ServiceState = {
  scope: Scope;
  unit: string;
  /** systemd's own words: `active`, `activating`, `failed`... */
  active: string;
  /** Starts with the computer, with nobody logged in. */
  atBoot: boolean;
  restarts: number;
  /** The account a system service runs as. */
  user?: string;
};

/** The account a system unit runs as, when one is installed for this environment. */
export function systemServiceUser(which: NodeEnv): string | undefined {
  try {
    return /^User=(\S+)$/m.exec(readFileSync(join(SYSTEM_DIR, unitName(which)), "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/** The installed service of an environment, its own account's first; undefined when there is none. */
export async function serviceState(
  ctx: CommandContext,
  which: NodeEnv = ctx.nodeEnv,
): Promise<ServiceState | undefined> {
  if (managerOf(ctx) === "launchd") {
    if (!existsSync(plistPath(ctx, which))) return undefined;
    const state = await agentState(ctx, which);
    return {
      scope: "user",
      unit: labelOf(which),
      active: state?.active ?? "inactive",
      // At login: nothing of this account runs on a Mac before it.
      atBoot: state !== undefined,
      restarts: Math.max(0, (state?.runs ?? 0) - 1),
    };
  }
  if (managerOf(ctx) === "windows") {
    const home = homeOf(ctx, which);
    if (!(await installedAt(home))) return undefined;
    return { scope: "user", unit: entryName(which), ...(await watchedState(home, which)) };
  }
  for (const scope of ["user", "system"] as const) {
    if (!existsSync(unitPath(ctx, scope, which))) continue;
    const unit = unitName(which);
    const shown = await exec(
      systemctl(scope, "show", unit, "-p", "ActiveState", "-p", "UnitFileState", "-p", "NRestarts"),
      { env: ctx.env, timeoutMs: 10_000 },
    ).catch(() => undefined);
    const value = (key: string) => new RegExp(`^${key}=(.*)$`, "m").exec(shown?.stdout ?? "")?.[1];
    const user = scope === "system" ? systemServiceUser(which) : undefined;
    const enabled = value("UnitFileState") === "enabled";
    return {
      scope,
      unit,
      active: value("ActiveState") || "unknown",
      atBoot: enabled && (scope === "system" || lingers(userInfo().username)),
      restarts: Number(value("NRestarts")) || 0,
      ...(user ? { user } : {}),
    };
  }
  return undefined;
}

/** Restarts an installed service; false when the system refused. */
export function restartService(
  ctx: CommandContext,
  state: ServiceState,
  which: NodeEnv,
): Promise<boolean> {
  if (managerOf(ctx) === "launchd") return restartAgent(ctx, which);
  if (managerOf(ctx) === "windows") return restartNode(homeOf(ctx, which));
  return step(ctx, systemctl(state.scope, "restart", state.unit));
}

async function writeUnit(ctx: CommandContext, scope: Scope, unit: string): Promise<boolean> {
  const path = unitPath(ctx, scope, ctx.nodeEnv);
  if (scope === "user") await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, unit, { mode: 0o644 });
  const name = unitName(ctx.nodeEnv);
  return (
    (await step(ctx, systemctl(scope, "daemon-reload"))) &&
    (await step(ctx, systemctl(scope, "enable", name))) &&
    // Not `enable --now`: a service already running takes the new unit too.
    (await step(ctx, systemctl(scope, "restart", name)))
  );
}

async function installUser(ctx: CommandContext): Promise<number> {
  const problem = await profileProblem(ctx);
  if (problem) {
    ctx.err(`The Claude Code profile cannot be used: ${problem}`);
    return 1;
  }
  const which = ctx.nodeEnv;
  let unit: string;
  try {
    unit = systemdUnit(selfCommand("--env", which, "run", "--service"), serviceEnv(ctx), { which });
  } catch (error) {
    ctx.err(`Cannot write the service: ${(error as Error).message}`);
    return 1;
  }
  if (!(await writeUnit(ctx, "user", unit))) {
    ctx.err(
      "Is systemd running for your account? On a server, install it system-wide: sudo devpit-node service install",
    );
    return 1;
  }
  const name = unitName(which);
  ctx.out(`Installed and started ${unitPath(ctx, "user", which)}`);
  ctx.out(`Logs: journalctl --user -u ${name} -f`);
  const { username } = userInfo();
  if (!lingers(username)) {
    // Own account only, which systemd allows without root on most systems.
    const done = await exec(["loginctl", "enable-linger"], { env: ctx.env, timeoutMs: 10_000 })
      .then((r) => r.code === 0)
      .catch(() => false);
    ctx.out(
      done
        ? "It starts with the computer, before you log in."
        : `To start it with the computer, before you log in: sudo loginctl enable-linger ${username}`,
    );
  }
  return 0;
}

/** A Mac's: the node of who is logged in, from each log in on. */
async function installAgent(ctx: CommandContext): Promise<number> {
  const problem = await profileProblem(ctx);
  if (problem) {
    ctx.err(`The Claude Code profile cannot be used: ${problem}`);
    return 1;
  }
  const which = ctx.nodeEnv;
  const command = selfCommand("--env", which, "run", "--service");
  const env = serviceEnv(ctx);
  env.PATH = [...new Set([...(env.PATH ?? "/usr/bin:/bin").split(":"), ...brew()])].join(":");
  const log = logPath(ctx, which);
  if ([...command, ...Object.values(env), log].some(hasControl)) {
    ctx.err("Cannot write the service: a service value cannot hold control characters.");
    return 1;
  }
  const why = await loadAgent(ctx, which, launchAgent(command, env, { which, log }));
  if (why) {
    ctx.err(
      `launchd did not start the service: ${why}. Install it from a Terminal of the account logged in to this Mac.`,
    );
    return 1;
  }
  ctx.out(`Installed and started ${plistPath(ctx, which)}`);
  ctx.out(`Logs: ${log}`);
  ctx.out("It starts when you log in to this Mac.");
  return 0;
}

async function installSystem(ctx: CommandContext, named: string | undefined): Promise<number> {
  const which = ctx.nodeEnv;
  const user = named ?? SYSTEM_USER;
  if (user === "root" || user === "0") {
    ctx.err("The node never runs as root: name another account, or none for a dedicated one.");
    return 2;
  }
  const account = async () => {
    const found = await exec(["getent", "passwd", user], { env: ctx.env, timeoutMs: 10_000 });
    const [, , uid, , , home] = found.stdout.trim().split(":");
    return found.code === 0 && uid && uid !== "0" && home ? { home } : undefined;
  };
  let unit: string;
  const command = selfCommand("--env", which, "run", "--service");
  try {
    let found = await account();
    if (!found && named) {
      ctx.err(`No account named ${user} on this computer (or it is root).`);
      return 1;
    }
    if (!found) {
      const create = ["useradd", "--system", "--user-group", "--create-home"];
      if (!(await step(ctx, [...create, "--home-dir", SYSTEM_HOME, "--shell", "/bin/bash", user])))
        return 1;
      found = await account();
    }
    if (!found) throw new Error(`could not read the account ${user}`);
    // The dedicated account's own tools (Claude Code installs in ~/.local/bin), then the system's.
    const path = `${found.home}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
    const env: Record<string, string> = { PATH: path, LANG: ctx.env.LANG || "C.UTF-8" };
    if (ctx.env.DEVPIT_NODE_CLOUD) env.DEVPIT_NODE_CLOUD = ctx.env.DEVPIT_NODE_CLOUD;
    unit = systemdUnit(command, env, { which, user });
  } catch (error) {
    ctx.err(`Cannot write the service: ${(error as Error).message}`);
    return 1;
  }
  const [binary = ""] = command;
  const reach = await exec(["runuser", "-u", user, "--", binary, "--version"], {
    env: accountEnv(ctx),
    cwd: "/",
    timeoutMs: 10_000,
  });
  if (reach.code !== 0) {
    ctx.err(
      `The account ${user} cannot run ${binary}. Install the node system-wide first: sudo sh node.sh --system`,
    );
    return 1;
  }
  if (!(await writeUnit(ctx, "system", unit))) return 1;
  const as = `sudo -iu ${user}`;
  const self = commandFor(which);
  ctx.out(`Installed and started ${unitPath(ctx, "system", which)}, running as ${user}`);
  ctx.out(`Logs: journalctl -u ${unitName(which)} -f`);
  ctx.out("Next, as that account:");
  ctx.out(`  ${as} claude auth login         # Claude Code, with your own account`);
  ctx.out(`  ${as} ${self} pair`);
  ctx.out(`  ${as} ${self} doctor`);
  return 0;
}

/** On Windows: the node of this account, from each logon on. */
async function installWindows(ctx: CommandContext): Promise<number> {
  const problem = await profileProblem(ctx);
  if (problem) {
    ctx.err(`The Claude Code profile cannot be used: ${problem}`);
    return 1;
  }
  const which = ctx.nodeEnv;
  // The installer runs the version it just put there: from here on that is the one in use.
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  const own = basename(dirname(process.execPath));
  if (layout && own !== "current" && own !== (await inUse(layout))) await use(layout, own);
  // PATH is asked of Windows at each logon, and not kept as it is now.
  const { PATH: _, LANG: __, ...env } = serviceEnv(ctx);
  const service = { command: selfCommand("--env", which, "run", "--service"), env };
  const supervisor = selfCommand("--env", which, "service", "supervise", ctx.paths.home);
  try {
    await installService(ctx.paths.home, which, service, supervisor);
  } catch (error) {
    ctx.err((error as Error).message);
    return 1;
  }
  ctx.out("Installed and started. It starts when you log on to this computer.");
  ctx.out(`Logs: ${windowsLog(ctx.paths.home)}`);
  return 0;
}

/** `service` on Windows; with `--sessions` an uninstall leaves no process, so no locked file either. */
async function windowsService(args: string[], ctx: CommandContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { sessions: { type: "boolean", default: false } },
  });
  const [action, home] = positionals;
  const which = ctx.nodeEnv;
  if (action === "supervise" && home) return supervise(home, EXIT_CONFIG);
  if (action === "install") return installWindows(ctx);
  if (action === "status") {
    const state = await serviceState(ctx);
    ctx.out(`Service:    ${state ? state.unit : `not installed (${entryName(which)})`}`);
    if (!state) return 1;
    ctx.out(`State:      ${state.active}, restarted ${state.restarts} times`);
    ctx.out(`At logon:   ${state.atBoot ? "yes" : "no"}`);
    return state.active === "active" ? 0 : 1;
  }
  if (action === "uninstall") {
    await removeService(ctx.paths.home, which);
    if (values.sessions) {
      const { unsure, still } = await endSessions(ctx);
      const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
      // Not the whole folder: the uninstaller that asked runs from it.
      if (layout) for (const dir of [layout.versions, layout.current]) endAllFrom(dir);
      if (unsure) ctx.err(`${unsure} session(s) may not have ended${still ? `: ${still}` : ""}.`);
    }
    ctx.out(
      `Removed the service. ${values.sessions ? "The" : "Open sessions keep running, and the"} node's state stays in ${ctx.paths.home}.`,
    );
    return 0;
  }
  ctx.err("Usage: devpit-node service <install | uninstall [--sessions] | status>");
  return 2;
}

const USAGE = "Usage: devpit-node service <install [--system] [--user NAME] | uninstall | status>";

export const serviceCommand: Command = async (args, ctx) => {
  const [action, ...rest] = args;
  const manager = managerOf(ctx);
  if (manager === "windows") return windowsService(args, ctx);
  if (!manager) {
    ctx.err("A service is installed on Linux, macOS and Windows only; use `devpit-node run`.");
    return 1;
  }
  const { values } = parseArgs({
    args: rest,
    options: { system: { type: "boolean", default: false }, user: { type: "string" } },
  });
  const which = ctx.nodeEnv;
  if (action === "install") {
    const system = values.system || values.user !== undefined || isRoot();
    if (manager === "launchd") {
      if (!system) return installAgent(ctx);
      ctx.err("On a Mac the node is a service of your own account: without sudo or --system.");
      return 1;
    }
    if (!system) return installUser(ctx);
    if (!isRoot()) {
      ctx.err("A system-wide service needs root: run it again with sudo.");
      return 1;
    }
    return installSystem(ctx, values.user);
  }
  const state = await serviceState(ctx);
  if (action === "status") {
    if (!state) {
      const name = manager === "launchd" ? labelOf(which) : unitName(which);
      ctx.out(`Service:    not installed (${name})`);
      return 1;
    }
    ctx.out(`Service:    ${state.unit} (${state.user ? `system, as ${state.user}` : "user"})`);
    ctx.out(`State:      ${state.active}, restarted ${state.restarts} times`);
    const at = manager === "launchd" ? "At log in: " : "At boot:   ";
    ctx.out(`${at} ${state.atBoot ? "yes" : "no"}`);
    return state.active === "active" ? 0 : 1;
  }
  if (action === "uninstall" && manager === "launchd") {
    if (!(await removeAgent(ctx, which))) {
      ctx.err("The service did not stop, so it was left installed. Try again.");
      return 1;
    }
    ctx.out(`Removed ${plistPath(ctx, which)}`);
    ctx.out("Open sessions keep running, and the node's state stays where it is.");
    return 0;
  }
  if (action === "uninstall") {
    const scope = state?.scope ?? (isRoot() ? "system" : "user");
    if (scope === "system" && !isRoot()) {
      ctx.err("This service is system-wide: run it again with sudo.");
      return 1;
    }
    await step(ctx, systemctl(scope, "disable", "--now", unitName(which)));
    const path = unitPath(ctx, scope, which);
    await rm(path, { force: true });
    await step(ctx, systemctl(scope, "daemon-reload"));
    ctx.out(`Removed ${path}`);
    ctx.out("Open sessions keep running, and the node's state stays where it is.");
    return 0;
  }
  ctx.err(`${USAGE}\nEnvironments: ${NODE_ENVS.join(", ")} (--env)`);
  return 2;
};
