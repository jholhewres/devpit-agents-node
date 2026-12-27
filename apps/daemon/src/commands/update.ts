import { Database } from "bun:sqlite";
import { appendFile, chmod, mkdtemp, readdir, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  defaultHome,
  exec,
  heldByApp,
  isAlive,
  NODE_ENVS,
  type NodeEnv,
  type NodePaths,
  nodePaths,
  readRuntimeState,
} from "@devpit/node-core";
import { AutoUpdateConsent, autoSource, NOTHING, noteFailed, offered } from "../auto-update.ts";
import { awake } from "../awake.ts";
import type { Command, CommandContext } from "../context.ts";
import { inUse, isCompiled, type Layout, layoutOf, use } from "../install.ts";
import { nodeArch, nodeOs } from "../platform.ts";
import {
  assetName,
  compareVersions,
  latestRelease,
  newestRelease,
  releaseSource,
  stage,
} from "../release.ts";
import { VERSION } from "../version.ts";
import {
  accountEnv,
  lastEnd,
  restartService,
  type ServiceState,
  serviceBinary,
  serviceFile,
  serviceState,
} from "./service.ts";
import type { StatusReport } from "./status.ts";

/** How long a restarted node has to come back as it was before the update is undone. */
const HEALTH_MS = 60_000;
/** A node that was not connected only has to stay up this long. */
const STEADY_MS = 10_000;
/** How often the app may start its node meanwhile: the one from before still counts as one. */
const MAX_STARTS = 3;

type Running = {
  which: NodeEnv;
  state: ServiceState;
  before: StatusReport | undefined;
  /** The desktop app's: its home, for it has no service. The app starts it again when it ends. */
  held?: NodePaths;
};

/** The app's node, in the words of a service. */
const HELD: ServiceState = {
  scope: "user",
  unit: "the desktop app's node",
  active: "active",
  autostart: false,
  atBoot: false,
  restarts: 0,
};

/** The process of the app's node, while it runs: away from the cloud to be updated too. */
async function heldPid(paths: NodePaths): Promise<number | undefined> {
  const state = await readRuntimeState(paths.state);
  return state && isAlive(state.pid) ? state.pid : undefined;
}

/** Whether what runs under a pid is one of this installation's versions, and not a reused one. */
const runsFrom = (layout: Layout, pid: number): Promise<boolean> =>
  process.platform !== "linux"
    ? Promise.resolve(true)
    : readlink(`/proc/${pid}/exe`).then(
        // Its version may have been removed since.
        (exe) => exe.startsWith(`${layout.versions}/`),
        () => false,
      );

/** The node's own `status --json`, asked as the account and home its service has. */
async function report(
  ctx: CommandContext,
  layout: Layout,
  which: NodeEnv,
  state: ServiceState,
  held?: NodePaths,
): Promise<StatusReport | undefined> {
  const { home } = held ?? (await serviceFile(ctx, state, which));
  let env: Record<string, string | undefined> = {
    ...ctx.env,
    DEVPIT_AGENTS_ENV: undefined,
    DEVPIT_NODE_HOME: home,
  };
  const status = [layout.binary, "--env", which, "status", "--json"];
  let command = status;
  if (state.user) {
    const account = await exec(["getent", "passwd", state.user], { env: ctx.env });
    const userHome = account.stdout.trim().split(":")[5];
    if (!userHome) return undefined;
    const set = [`HOME=${userHome}`, ...(home ? [`DEVPIT_NODE_HOME=${home}`] : [])];
    command = ["runuser", "-u", state.user, "--", "env", ...set, ...status];
    env = accountEnv(ctx);
  }
  const said = await exec(command, { env, cwd: "/", timeoutMs: 15_000 }).catch(() => undefined);
  try {
    return JSON.parse(said?.stdout ?? "") as StatusReport;
  } catch {
    return undefined;
  }
}

/** The services that run this installation; another's, or a checkout's, are left alone. */
async function running(ctx: CommandContext, layout: Layout): Promise<Running[]> {
  const found: Running[] = [];
  for (const which of NODE_ENVS) {
    const state = await serviceState(ctx, which);
    if (!state) {
      const held = which === ctx.nodeEnv ? ctx.paths : nodePaths(defaultHome(ctx.env, which));
      // One home named for both environments is one node.
      if (found.some((other) => other.held?.home === held.home)) continue;
      const pid = (await heldByApp(held).catch(() => undefined)) && (await heldPid(held));
      if (pid && (await runsFrom(layout, pid)))
        found.push({
          which,
          state: HELD,
          held,
          before: await report(ctx, layout, which, HELD, held),
        });
      continue;
    }
    if (state.active !== "active" && state.active !== "activating") continue;
    if ((await serviceBinary(ctx, state, which)) !== layout.binary) continue;
    found.push({ which, state, before: await report(ctx, layout, which, state) });
  }
  return found;
}

/** Whether a restarted service came back on `version`, and connected when it was before. */
async function healthy(
  ctx: CommandContext,
  layout: Layout,
  service: Running,
  version: string,
): Promise<boolean> {
  const waited = awake();
  if (service.held) {
    let since: number | undefined;
    let pid: number | undefined;
    let starts = 0;
    while (waited() < HEALTH_MS) {
      await Bun.sleep(1000);
      const now = await report(ctx, layout, service.which, service.state, service.held);
      const same = (await readRuntimeState(service.held.state))?.pid;
      if (same !== pid) {
        since = undefined;
        pid = same;
        // The app starts it over and over: it does not stay up.
        if (++starts > MAX_STARTS) return false;
      }
      if (!now?.running || now.version !== version) continue;
      if (service.before?.connected && !now.connected) continue;
      since ??= waited();
      if (service.before?.connected || waited() - since >= STEADY_MS) return true;
    }
    return false;
  }
  const first = (await serviceState(ctx, service.which))?.restarts ?? 0;
  while (waited() < HEALTH_MS) {
    await Bun.sleep(1000);
    const state = await serviceState(ctx, service.which);
    // Started again by the system: the new version does not stay up.
    if (!state || state.active === "failed" || state.restarts > first) return false;
    const now = await report(ctx, layout, service.which, service.state);
    const up = state.active === "active" && (!now?.running || now.version === version);
    if (service.before?.connected) {
      if (up && now?.running && now.connected) return true;
    } else if (up && waited() >= STEADY_MS) return true;
  }
  return false;
}

/** Ends the app's node alone, for the app to start it again from the version in use. */
async function endHeld(layout: Layout, paths: NodePaths): Promise<boolean> {
  const pid = await heldPid(paths);
  // None: it does not stay up, and the app tries again by itself.
  if (!pid || !(await runsFrom(layout, pid))) return true;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 300; i++) {
    if (!isAlive(pid)) return true;
    await Bun.sleep(100);
  }
  return false;
}

/** Puts a version in use and restarts what runs it; the services that did not come back well. */
async function switchTo(
  ctx: CommandContext,
  layout: Layout,
  services: Running[],
  version: string,
): Promise<string[]> {
  await use(layout, version);
  const bad: string[] = [];
  for (const service of services) {
    ctx.out(`Restarting ${service.state.unit}; its open sessions keep running...`);
    const ok =
      (await (service.held
        ? endHeld(layout, service.held)
        : restartService(ctx, service.state, service.which))) &&
      (await healthy(ctx, layout, service, version));
    if (!ok) {
      const why = service.held
        ? "see app.log in its home"
        : await lastEnd(ctx, service.state, service.which);
      bad.push(`${service.state.unit} (${why})`);
      break;
    }
  }
  return bad;
}

/** One line per attempt, beside the versions: what was installed, from where and how it went. */
async function record(layout: Layout, line: string): Promise<void> {
  const path = join(layout.root, "updates.log");
  const text = `${new Date().toISOString()} ${line.replace(/\s+/g, " ")}\n`;
  await appendFile(path, text, { mode: 0o600 })
    // One an earlier version made is open to every account.
    .then(() => chmod(path, 0o600))
    .catch(() => {});
}

/** Keeps the version in use and the one before it. */
async function prune(layout: Layout, keep: (string | undefined)[]): Promise<void> {
  for (const name of await readdir(layout.versions)) {
    if (!keep.includes(name))
      // On Windows one an open session still runs from stays until the next update.
      await rm(join(layout.versions, name), { recursive: true, force: true }).catch((error) => {
        if (process.platform !== "win32") throw error;
      });
  }
}

/** Runs alone among updates of one installation; the system lets go of it however this process ends. */
async function only<T>(layout: Layout, work: () => Promise<T>): Promise<T> {
  const lock = new Database(join(layout.root, ".update.lock"));
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (!(error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw error;
      throw new Error("Another update of this node is under way.");
    }
    return await work();
  } finally {
    lock.close();
  }
}

/** Puts a version in use; one that does not come back well is undone. Answers whether it stayed. */
async function putInUse(
  ctx: CommandContext,
  layout: Layout,
  services: Running[],
  to: { version: string; before: string | undefined; what: string; rollback: boolean },
): Promise<boolean> {
  const { version, before, what } = to;
  const bad = await switchTo(ctx, layout, services, version);
  if (!bad.length) {
    await prune(layout, [version, before]);
    await record(layout, `${what}: done`);
    return true;
  }
  ctx.err(`${bad.join(", ")} did not come back well on ${version}.`);
  if (!before || !to.rollback) {
    await record(layout, `${what}: kept, though not well: ${bad.join(", ")}`);
    return false;
  }
  ctx.err(`Going back to ${before}.`);
  // Before the node starts again: it tells the web. Root keeps no node's files.
  if (services.every((s) => s.state.scope === "user"))
    await noteFailed(ctx.paths, version).catch(() => {});
  const still = await switchTo(ctx, layout, services, before);
  await rm(join(layout.versions, version), { recursive: true, force: true }).catch(() => {});
  await record(layout, `${what}: undone: ${bad.join(", ")}`);
  ctx.err(
    still.length
      ? `${still.join(", ")} is not well on ${before} either: run \`devpit-node doctor\`.`
      : `${before} is running again.`,
  );
  return false;
}

/**
 * What the node runs to update itself. First it gets ready the version let
 * out to this computer, and says it. Then, with `ready`, it puts it in use:
 * the node has seen that it has nothing to do and left the cloud, and any
 * other service of this installation must be idle too.
 */
export async function updateAlone(
  ctx: CommandContext,
  layout: Layout,
  ready?: string,
  keys?: readonly string[],
): Promise<number> {
  if (!(await new AutoUpdateConsent(ctx.paths.updates).allowed())) return NOTHING;
  return only(layout, async () => {
    const source = autoSource(ctx.env);
    const before = await inUse(layout);
    if (!before) throw new Error("No version is in use.");
    const trust = keys ? { keys } : {};
    const version = await offered(ctx.paths, source, { current: before, ...trust });
    if (!version || (ready && version !== ready)) return NOTHING;
    const what = `${before} to ${version} from ${source.name}, by itself`;
    try {
      await stage(layout, { version, source }, assetName(nodeOs(), nodeArch()), trust);
    } catch (error) {
      await record(layout, `${what}: refused: ${(error as Error).message}`);
      throw error;
    }
    if (!ready) {
      ctx.out(version);
      return 0;
    }
    const services = await running(ctx, layout);
    const own = services.find((s) => s.which === ctx.nodeEnv);
    if (!own) throw new Error("Neither a service nor the app runs this node.");
    // Away from the cloud it does not count as running: back in it, work may have come since.
    if (own.before?.running !== false) throw new Error("The node went back to its work.");
    const busy = services.find((s) => s !== own && s.before?.running !== false && !s.before?.idle);
    if (busy) throw new Error(`${busy.state.unit} is at work.`);
    // It left the cloud for this; the new version must reach it.
    const back = { paired: true, running: true, connected: true };
    const all = [{ ...own, before: back }, ...services.filter((s) => s !== own)];
    return (await putInUse(ctx, layout, all, { version, before, what, rollback: true })) ? 0 : 1;
  });
}

export const updateCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({
    args,
    options: {
      from: { type: "string" },
      check: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      // Keeps the new version even when the service does not come back well.
      "no-rollback": { type: "boolean", default: false },
      // A folder of the operator's own build, which nobody signed.
      unsigned: { type: "boolean", default: false },
      // What the node itself runs (`updateAlone`).
      auto: { type: "boolean", default: false },
      ready: { type: "string" },
    },
  });
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  if (values.auto) return layout ? updateAlone(ctx, layout, values.ready) : NOTHING;
  if (values.unsigned && (!values.from || values.from.includes("://"))) {
    ctx.err("--unsigned is only for --from a folder: what comes from the web is signed.");
    return 2;
  }
  const scratch = await mkdtemp(join(tmpdir(), "devpit-node-update-"));
  try {
    const found = values.from
      ? latestRelease(releaseSource(values.from), scratch)
      : newestRelease(nodeOs(), scratch);
    const release = await found.catch(async (error: Error) => {
      if (layout && !values.check) await record(layout, `refused: ${error.message}`);
      throw error;
    });
    const { version } = release;
    const newer = compareVersions(version, VERSION);
    if (values.check) {
      ctx.out(
        newer > 0 ? `${version} is available (this is ${VERSION}).` : `${VERSION} is current.`,
      );
      return 0;
    }
    if (!layout) {
      ctx.err("This node runs from a build or a checkout; only an installed one updates itself.");
      return 1;
    }
    if (newer <= 0 && !values.force) {
      ctx.out(
        newer === 0
          ? `${VERSION} is current.`
          : `${version} is older than ${VERSION}; --force installs it anyway.`,
      );
      return 0;
    }
    const before = await inUse(layout);
    if (before === version) {
      ctx.err(`${version} is the version in use.`);
      return 1;
    }
    ctx.out(`Installing ${version} from ${release.source.name}...`);
    const what = `${before ?? "none"} to ${version} from ${release.source.name}`;
    return await only(layout, async () => {
      try {
        const { unsigned } = values;
        await stage(layout, release, assetName(nodeOs(), nodeArch()), { unsigned });
      } catch (error) {
        await record(layout, `${what}: refused: ${(error as Error).message}`);
        throw error;
      }
      const services = await running(ctx, layout);
      const rollback = !values["no-rollback"];
      if (!(await putInUse(ctx, layout, services, { version, before, what, rollback }))) return 1;
      ctx.out(`Updated ${before ?? VERSION} to ${version}.`);
      if (!services.length)
        ctx.out("No service runs this node: restart it to use the new version.");
      return 0;
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};
