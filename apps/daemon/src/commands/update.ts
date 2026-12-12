import {
  appendFile,
  chmod,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { exec, NODE_ENVS, type NodeEnv } from "@devpit/node-core";
import type { Command, CommandContext } from "../context.ts";
import { isCompiled, type Layout, layoutOf } from "../install.ts";
import { nodeArch, nodeOs } from "../platform.ts";
import { assetName, compareVersions, latestRelease, releaseSources, stage } from "../release.ts";
import { VERSION } from "../version.ts";
import {
  accountEnv,
  lastEnd,
  restartService,
  type ServiceState,
  serviceState,
  unitPath,
} from "./service.ts";
import type { StatusReport } from "./status.ts";

/** How long a restarted node has to come back as it was before the update is undone. */
const HEALTH_MS = 60_000;
/** A node that was not connected only has to stay up this long. */
const STEADY_MS = 10_000;

type Running = { which: NodeEnv; state: ServiceState; before: StatusReport | undefined };

/** The version `current` points at. */
async function inUse(layout: Layout): Promise<string | undefined> {
  return readlink(layout.current).then(basename, () => undefined);
}

/** Points `current` at a version, in one rename. */
async function use(layout: Layout, version: string): Promise<void> {
  const link = join(layout.root, `.current-${process.pid}`);
  await rm(link, { force: true });
  await symlink(join("versions", version), link);
  await rename(link, layout.current);
}

/** The node's own `status --json`, asked as the account and home its service has. */
async function report(
  ctx: CommandContext,
  layout: Layout,
  which: NodeEnv,
  state: ServiceState,
): Promise<StatusReport | undefined> {
  const unit = await readFile(unitPath(ctx, state.scope, which), "utf8").catch(() => "");
  const home = /^Environment="DEVPIT_NODE_HOME=([^"\\%]+)"$/m.exec(unit)?.[1];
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
    if (!state || (state.active !== "active" && state.active !== "activating")) continue;
    const unit = await readFile(unitPath(ctx, state.scope, which), "utf8").catch(() => "");
    if (!unit.includes(`ExecStart="${layout.binary}"`)) continue;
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
  const started = Date.now();
  const first = (await serviceState(ctx, service.which))?.restarts ?? 0;
  while (Date.now() - started < HEALTH_MS) {
    await Bun.sleep(1000);
    const state = await serviceState(ctx, service.which);
    // Started again by systemd: the new version does not stay up.
    if (!state || state.active === "failed" || state.restarts > first) return false;
    const now = await report(ctx, layout, service.which, service.state);
    const up = state.active === "active" && (!now?.running || now.version === version);
    if (service.before?.connected) {
      if (up && now?.running && now.connected) return true;
    } else if (up && Date.now() - started >= STEADY_MS) return true;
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
      (await restartService(ctx, service.state)) && (await healthy(ctx, layout, service, version));
    if (!ok) {
      bad.push(`${service.state.unit} (${await lastEnd(ctx, service.state)})`);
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
      await rm(join(layout.versions, name), { recursive: true, force: true });
  }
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
    },
  });
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  const scratch = await mkdtemp(join(tmpdir(), "devpit-node-update-"));
  try {
    const sources = releaseSources(values.from, ctx.env);
    const release = await latestRelease(sources, scratch).catch(async (error: Error) => {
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
    const from = `${before ?? "none"} to ${version} from ${release.source.name}`;
    try {
      await stage(layout, release, assetName(nodeOs(), nodeArch()));
    } catch (error) {
      await record(layout, `${from}: refused: ${(error as Error).message}`);
      throw error;
    }
    const services = await running(ctx, layout);
    const bad = await switchTo(ctx, layout, services, version);
    if (bad.length) {
      ctx.err(`${bad.join(", ")} did not come back well on ${version}.`);
      if (!before || values["no-rollback"]) {
        await record(layout, `${from}: kept, though not well: ${bad.join(", ")}`);
        return 1;
      }
      ctx.err(`Going back to ${before}.`);
      const still = await switchTo(ctx, layout, services, before);
      await rm(join(layout.versions, version), { recursive: true, force: true });
      await record(layout, `${from}: undone: ${bad.join(", ")}`);
      ctx.err(
        still.length
          ? `${still.join(", ")} is not well on ${before} either: run \`devpit-node doctor\`.`
          : `${before} is running again.`,
      );
      return 1;
    }
    await prune(layout, [version, before]);
    await record(layout, `${from}: done`);
    ctx.out(`Updated ${before ?? VERSION} to ${version}.`);
    if (!services.length) ctx.out("No service runs this node: restart it to use the new version.");
    return 0;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};
