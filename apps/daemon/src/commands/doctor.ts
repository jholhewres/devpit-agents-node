import { existsSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_VAR,
  type AcpFound,
  claudeMissing,
  cloudEndpoint,
  detect,
  exec,
  GIT_MISSING,
  gitBash,
  heldByApp,
  isAlive,
  keepsCodexKey,
  MIN_CODEX,
  OPENCODE,
  onlyOurs,
  readRuntimeState,
  SecretStore,
  TESTED_CODEX,
} from "@devpit/node-core";
import type { CliInfo, NodeCheck } from "@devpit/protocol";
import type { Command, CommandContext } from "../context.ts";
import { instanceAlive, instanceSocket } from "../instance.ts";
import { logPath } from "../launchd.ts";
import { readLocalState } from "../local.ts";
import { openCodeOf } from "../opencode.ts";
import { peopleOf } from "../people.ts";
import { VERSION } from "../version.ts";
import { logPath as windowsLog } from "../windows-service.ts";
import { commandFor, managerOf, serviceState } from "./service.ts";

export type Check = {
  name: string;
  /** What the cloud knows it by, when it is told (`reportedChecks`). */
  id?: string;
  ok: boolean;
  detail: string;
  /** Without it the node does not work; a check not required only warns. */
  required: boolean;
  /** The command, or step, that fixes it. */
  fix?: string;
};

/** Whether this Linux is Windows' WSL. */
const isWsl = () => /microsoft/i.test(release());

/** Whether systemd is this system's init, so a service can be installed at all. */
const hasSystemd = () => existsSync("/run/systemd/system");

/** The command that installs a package here, by the package manager found. */
export function installCommand(ctx: CommandContext, name: string): string {
  // A Mac has no other, and may not have this one yet.
  if (managerOf(ctx) === "launchd") return `brew install ${name}`;
  for (const [manager, line] of [
    ["apt-get", "sudo apt-get install -y"],
    ["dnf", "sudo dnf install -y"],
    ["pacman", "sudo pacman -S"],
    ["apk", "sudo apk add"],
    ["brew", "brew install"],
  ] as const)
    if (Bun.which(manager, { PATH: ctx.env.PATH ?? "" })) return `${line} ${name}`;
  return `install ${name} with your package manager`;
}

const windows = process.platform === "win32";

/** What Windows has no equivalent of here, said wherever the checks are shown. */
const ISOLATION: Check = {
  name: "isolation",
  ok: false,
  detail: "commands run with your own account: native Windows does not isolate them",
  required: false,
};

async function checkGit(ctx: CommandContext): Promise<Check> {
  if (windows) {
    const found = gitBash(ctx.env);
    const ok = "path" in found;
    const detail = ok
      ? found.path
      : found.refused
        ? `${found.refused}: other accounts can change it there`
        : "Git for Windows is not installed";
    const fix = ok ? GIT_MISSING : found.missing;
    return { name: "git", id: "git", ok, detail, required: true, fix };
  }
  const path = Bun.which("git", { PATH: ctx.env.PATH ?? "" });
  const shown = path
    ? await exec([path, "--version"], { env: ctx.env, timeoutMs: 5000 }).catch(() => undefined)
    : undefined;
  const ok = shown?.code === 0;
  return {
    name: "git",
    id: "git",
    ok,
    detail: ok ? (shown.stdout.split("\n")[0] ?? "").slice(0, 80) : "not found on PATH",
    required: true,
    fix: installCommand(ctx, "git"),
  };
}

async function checkService(ctx: CommandContext): Promise<Check[]> {
  if (await heldByApp(ctx.paths).catch(() => undefined))
    return [
      { name: "service", ok: true, detail: "the desktop app runs the node", required: false },
    ];
  const self = commandFor(ctx.nodeEnv);
  const manager = managerOf(ctx);
  if (!manager)
    return [
      {
        name: "service",
        ok: false,
        detail: "a service is installed on Linux, macOS and Windows only",
        required: false,
        fix: `${self} run`,
      },
    ];
  const state = await serviceState(ctx);
  // Opened by the app, which runs the node itself: no service is missed.
  if (!state && ctx.env.DEVPIT_IN_APP)
    return [
      { name: "service", ok: true, detail: "the desktop app runs the node", required: false },
    ];
  if (manager === "launchd") {
    // Typed in a Terminal, whose PATH on a new Mac has no ~/.local/bin.
    const there = existsSync(join(ctx.env.HOME || homedir(), ".local/bin/devpit-node"));
    const fix = `${there ? "~/.local/bin/" : ""}${self} service install`;
    if (!state)
      return [
        {
          name: "service",
          ok: false,
          detail: "not installed: the node runs only while `run` does",
          required: false,
          fix,
        },
      ];
    return [
      {
        name: "service",
        ok: state.active === "active",
        detail: `${state.unit} ${state.active}, restarted ${state.restarts} times`,
        required: true,
        fix: `${fix}; its log: ${logPath(ctx, ctx.nodeEnv)}`,
      },
      {
        name: "start at log in",
        id: "boot",
        ok: state.atBoot,
        detail: state.atBoot ? "when you log in to this Mac" : "no",
        required: false,
        fix: `${self} config set autostart on`,
      },
    ];
  }
  if (manager === "windows")
    return [
      {
        name: "service",
        ok: state?.active === "active",
        detail: state ? `${state.active}, restarted ${state.restarts} times` : "not installed",
        required: state !== undefined,
        fix: `${self} service install; its log: ${windowsLog(ctx.paths.home)}`,
      },
      {
        name: "start at logon",
        id: "boot",
        ok: state?.atBoot === true,
        detail: state?.atBoot ? "yes" : "no",
        required: false,
        fix: `${self} service install`,
      },
    ];
  if (!state) {
    const systemd = hasSystemd();
    return [
      {
        name: "service",
        ok: false,
        detail: systemd ? "not installed: the node runs only while `run` does" : "no systemd here",
        required: false,
        fix: systemd
          ? `${self} service install`
          : isWsl()
            ? "add `[boot]` and `systemd=true` to /etc/wsl.conf, then run `wsl --shutdown` in Windows"
            : `${self} run, kept up by your own supervisor`,
      },
    ];
  }
  const systemctl = state.scope === "user" ? "systemctl --user" : "sudo systemctl";
  const journal = state.scope === "user" ? "journalctl --user" : "sudo journalctl";
  return [
    {
      name: "service",
      ok: state.active === "active",
      detail: `${state.unit} ${state.active}, restarted ${state.restarts} times`,
      required: true,
      fix: `${systemctl} restart ${state.unit}; its log: ${journal} -u ${state.unit} -n 50`,
    },
    {
      name: "start at boot",
      id: "boot",
      ok: state.atBoot,
      detail: state.atBoot
        ? "yes"
        : state.autostart
          ? "no: it stops when you log out"
          : "no: turned off",
      required: false,
      fix:
        state.scope === "user"
          ? state.autostart
            ? "sudo loginctl enable-linger $USER"
            : `${self} config set autostart on`
          : `${systemctl} enable ${state.unit}`,
    },
  ];
}

/** A Codex newer than the tested ones runs all the same: it is only told. */
export function checkCodex({ path, version, engine }: CliInfo): Check {
  const newer = version !== undefined && Bun.semver.order(version, TESTED_CODEX) > 0;
  return {
    name: "codex",
    ok: engine !== undefined && !newer,
    detail:
      `${path} ${version ?? ""}${engine && newer ? `, newer than ${TESTED_CODEX}, the last one tested` : ""}`.trim(),
    required: false,
    fix: engine
      ? `agents still run on it; if one fails, install Codex ${TESTED_CODEX}`
      : `agents need Codex ${MIN_CODEX} or newer: update it`,
  };
}

/** OpenCode, for who kept a key for it. */
export function checkOpenCode({ path, version, why }: AcpFound): Check {
  return {
    name: "opencode",
    ok: why === undefined,
    detail: `${path} ${version ?? ""}`.trim(),
    required: false,
    fix:
      why === "unsealed"
        ? "agents do not run on it here: this computer cannot close it in, which needs Linux 6.12 or newer"
        : `agents need OpenCode ${OPENCODE.min} or newer: update it`,
  };
}

/** What the web shows of this computer besides its CLIs, tmux and folders. */
export async function reportedChecks(ctx: CommandContext): Promise<NodeCheck[]> {
  const checks = [
    await checkGit(ctx),
    ...(await checkService(ctx)),
    ...(windows ? [ISOLATION] : []),
  ];
  return checks.map((c) => ({
    id: c.id ?? c.name,
    ok: c.ok,
    required: c.required,
    detail: c.detail.slice(0, 200),
    ...(c.fix && !c.ok ? { fix: c.fix.slice(0, 300) } : {}),
  }));
}

/** Whether the cloud answers over HTTP at all; any answer counts, and none carries a token. */
async function reachable(url: string): Promise<string | undefined> {
  try {
    const answer = await fetch(url, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    await answer.body?.cancel();
    return undefined;
  } catch (error) {
    return (error as Error).name === "TimeoutError" ? "no answer in 5 s" : "cannot connect";
  }
}

/** Everything the node needs of this computer, and how to put right what is wrong. */
export async function checksOf(ctx: CommandContext): Promise<Check[]> {
  const self = commandFor(ctx.nodeEnv);
  const [found, local, git, service, state, openCode] = await Promise.all([
    detect({
      env: ctx.env,
      codexKey: () => keepsCodexKey(ctx.paths),
      ...(ctx.config.claude ? { claudeBin: ctx.config.claude } : {}),
    }),
    readLocalState(ctx),
    checkGit(ctx),
    checkService(ctx),
    readRuntimeState(ctx.paths.state),
    openCodeOf(ctx).look(),
  ]);
  const keepsKey = await new SecretStore(ctx.paths.secrets).names().then(
    (names) => names.some(OPENCODE.isKey),
    () => false,
  );
  const claude = found.clis.find((c) => c.name === "claude");
  const codex = found.clis.find((c) => c.name === "codex");
  const { credentials, folders } = local;
  const socket = instanceSocket(ctx.paths.home);
  const running =
    state !== undefined &&
    state.connection !== "stopped" &&
    isAlive(state.pid) &&
    (socket ? await instanceAlive(socket) : true);

  const checks: Check[] = [
    {
      name: "version",
      // An update, or a new build, is in use only once the node starts again.
      ok: !running || state.version === undefined || state.version === VERSION,
      detail:
        running && state.version && state.version !== VERSION
          ? `${VERSION}, but ${state.version} is running`
          : `${VERSION} (${ctx.nodeEnv}, ${ctx.paths.home})`,
      required: false,
      fix: "restart the node",
    },
    {
      name: windows ? "terminal" : "tmux",
      ok: found.tmux.installed,
      detail: windows
        ? "the node's own"
        : found.tmux.installed
          ? `tmux ${found.tmux.version ?? "(unknown version)"}`
          : "not found on PATH",
      required: true,
      fix: installCommand(ctx, "tmux"),
    },
    git,
    ...(windows && ctx.config.claude && !onlyOurs(ctx.config.claude)
      ? [
          {
            name: "claude's place",
            ok: false,
            detail: `other accounts of this computer can change ${ctx.config.claude}`,
            required: false,
            fix: "install Claude Code for your own account, and name that one in the node's config",
          },
        ]
      : []),
    {
      name: "claude",
      ok: Boolean(claude?.installed),
      detail: claude?.installed
        ? `${claude.path} ${claude.version ?? ""}`.trim()
        : windows
          ? ctx.config.claude
            ? `${ctx.config.claude}, named in the node's config, is not a program it can run`
            : claudeMissing("this computer", ctx.env)
          : "not found on PATH",
      required: true,
      fix: windows
        ? "in PowerShell: irm https://claude.ai/install.ps1 | iex"
        : "curl -fsSL https://claude.ai/install.sh | bash",
    },
    {
      name: "claude login",
      ok: claude?.loggedIn === true,
      detail:
        claude?.loggedIn === true
          ? "logged in"
          : claude?.loggedIn === false
            ? "not logged in"
            : "unknown",
      required: true,
      fix: ctx.env[ACCOUNT_VAR]
        ? "log in with the command that opens the default account"
        : `${ctx.env.CLAUDE_CONFIG_DIR ? "CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR " : ""}claude auth login`,
    },
    // Only for who gave this computer a key for it: no other needs it.
    ...(codex?.loggedIn ? [checkCodex(codex)] : []),
    ...(openCode && keepsKey ? [checkOpenCode(openCode)] : []),
    {
      name: "paired",
      ok: credentials !== undefined,
      detail: credentials
        ? `node ${credentials.nodeId}`
        : (local.credentialsError ?? "not paired yet"),
      // A refused file is a fault to fix, not a step still to take.
      required: local.credentialsError !== undefined,
      fix: local.credentialsError ? `${self} pair --force` : `${self} pair`,
    },
    {
      name: "folders",
      ok: folders > 0,
      detail: local.foldersError
        ? local.foldersError
        : local.free
          ? "any of this computer"
          : local.automatic
            ? "your common folders, by themselves"
            : folders
              ? `only the ${folders} you listed`
              : "none: no session can open",
      required: local.foldersError !== undefined,
      fix: `${self} folders auto`,
    },
    ...service,
    ...(windows ? [ISOLATION] : []),
  ];
  if (credentials) {
    const { http } = cloudEndpoint(credentials.cloud);
    const online = running && state.connection === "online";
    const refused = running && state.connection === "refused";
    const problem = online ? undefined : await reachable(http);
    checks.push({
      name: "cloud",
      ok: online,
      detail: online
        ? `connected to ${http}`
        : refused
          ? `${http} refused this node${state.refusedReason ? `: ${state.refusedReason}` : ""}`
          : problem
            ? `${http}: ${problem}`
            : `${http} answers, but the node is ${running ? "not connected" : "not running"}`,
      required: running || problem !== undefined,
      fix: refused
        ? `${self} pair --force`
        : problem
          ? "check the network; the node connects again by itself"
          : running
            ? "wait a minute; it connects again by itself"
            : service.some(({ ok }) => ok)
              ? "start the node"
              : `${self} service install`,
    });
  }
  const people = peopleOf(ctx, { claudeBin: () => claude?.path });
  // Only of a computer given to a team: one for personal use never hears of it.
  if (await people.given()) {
    const problem = await people.look();
    checks.push({
      name: "team",
      ok: !problem,
      detail: problem ? problem.message : "each person is kept apart from the others",
      required: false,
      ...(problem ? { fix: "devpit-node team enable" } : {}),
    });
  }
  return checks;
}

export const doctorCommand: Command = async (_args, ctx) => {
  const checks = await checksOf(ctx);
  for (const c of checks) {
    ctx.out(`${c.ok ? "ok  " : c.required ? "FAIL" : "warn"}  ${c.name.padEnd(13)} ${c.detail}`);
    if (!c.ok && c.fix) ctx.out(`      ${"".padEnd(13)} fix: ${c.fix}`);
  }
  return checks.some((c) => c.required && !c.ok) ? 1 : 0;
};
