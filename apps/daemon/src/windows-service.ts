import { closeSync, openSync, renameSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  alive,
  exec,
  gitBash,
  imageOf,
  type NodeEnv,
  privateDir,
  type Root,
  readJson,
  rootOf,
  windowsProcesses,
  writePrivateFile,
} from "@devpit/node-core";
import { z } from "zod";

/**
 * The node as a service of one Windows account, with no administrator: an entry
 * of the account's own `Run` key starts, at each logon and with no window, a
 * process that keeps the node running.
 */
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const AGAIN_MS = 5_000;
const STOP_MS = 10_000;
const MAX_LOG = 5 * 1024 * 1024;

const installed = z.object({
  command: z.array(z.string()).min(1),
  env: z.record(z.string(), z.string()),
});
export type Installed = z.infer<typeof installed>;

const root = z.object({ pid: z.number().int().min(2), started: z.string().min(1) });
const watched = z.object({
  supervisor: root,
  node: root.optional(),
  restarts: z.number().int(),
  lastExit: z.number().int().optional(),
});
type Watched = z.infer<typeof watched>;

const installedPath = (home: string) => join(home, "service.json");
const watchedPath = (home: string) => join(home, "service-state.json");
export const logPath = (home: string) => join(home, "node.log");

export const entryName = (which: NodeEnv) =>
  which === "prod" ? "devpit Agents" : `devpit Agents (${which})`;

const system = (name: string) =>
  join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows", "System32", name);
const reg = (...args: string[]) => exec([system("reg.exe"), ...args], { timeoutMs: 10_000 });

async function read<T>(path: string, shape: z.ZodType<T>): Promise<T | undefined> {
  const found = shape.safeParse(await readJson(path).catch(() => undefined));
  return found.success ? found.data : undefined;
}

export const installedAt = (home: string) => read(installedPath(home), installed);
const isUp = (one: Root | undefined): one is Root => one !== undefined && alive([one]).length > 0;

/** What the account starts at logon; a path of Windows holds no quote. */
export const logonCommand = (supervisor: string[]) =>
  [system("conhost.exe"), "--headless", ...supervisor].map((part) => `"${part}"`).join(" ");

export async function installService(
  home: string,
  which: NodeEnv,
  service: Installed,
  supervisor: string[],
): Promise<void> {
  await privateDir(home);
  await stopService(home);
  await writePrivateFile(installedPath(home), `${JSON.stringify(service, null, 2)}\n`);
  const value = logonCommand(supervisor);
  const added = await reg(
    "add",
    RUN_KEY,
    "/v",
    entryName(which),
    "/t",
    "REG_SZ",
    "/d",
    value,
    "/f",
  );
  if (added.code !== 0)
    throw new Error(`Windows did not take the start at logon: ${added.stderr.trim()}`);
  const [program = "", ...args] = supervisor;
  Bun.spawn([program, ...args], {
    cwd: home,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();
  if (!(await nodeUp(home))) throw new Error(`The node did not start. Its log: ${logPath(home)}`);
}

/** Waits for a node other than `before` to run. */
async function nodeUp(home: string, before?: Root): Promise<boolean> {
  for (const end = Date.now() + 30_000; Date.now() < end; await Bun.sleep(200)) {
    const node = (await read(watchedPath(home), watched))?.node;
    if (isUp(node) && node.pid !== before?.pid) return true;
  }
  return false;
}

async function end(one: Root | undefined): Promise<void> {
  if (!isUp(one)) return;
  try {
    process.kill(one.pid, "SIGKILL");
  } catch {
    // It ended by itself.
  }
  for (const until = Date.now() + STOP_MS; isUp(one); await Bun.sleep(50))
    if (Date.now() > until) throw new Error(`Process ${one.pid} of the node does not end.`);
}

/** Ends the supervisor, then the node; open sessions are processes of their own and go on. */
export async function stopService(home: string): Promise<void> {
  const state = await read(watchedPath(home), watched);
  await end(state?.supervisor);
  // It may have started another node since.
  await end((await read(watchedPath(home), watched))?.node);
}

/** The supervisor starts it again, as whatever `current` is by then. */
export async function restartNode(home: string): Promise<boolean> {
  const state = await read(watchedPath(home), watched);
  if (!isUp(state?.supervisor)) return false;
  await end(state.node);
  return nodeUp(home, state.node);
}

export async function removeService(home: string, which: NodeEnv): Promise<void> {
  await reg("delete", RUN_KEY, "/v", entryName(which), "/f");
  await stopService(home);
  await rm(installedPath(home), { force: true });
  await rm(watchedPath(home), { force: true });
}

/** Ends whatever else runs from an installation's folder, which Windows would not let go of. */
export function endAllFrom(folder: string): void {
  const inside = `${resolve(folder).toLowerCase()}\\`;
  for (const { pid } of windowsProcesses()) {
    if (pid === process.pid || !imageOf(pid)?.toLowerCase().startsWith(inside)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It ended by itself.
    }
  }
}

export async function watchedState(
  home: string,
  which: NodeEnv,
): Promise<{ active: string; atBoot: boolean; restarts: number; lastExit?: number }> {
  const state = await read(watchedPath(home), watched);
  const entry = await reg("query", RUN_KEY, "/v", entryName(which)).catch(() => undefined);
  return {
    active: isUp(state?.node)
      ? "active"
      : isUp(state?.supervisor)
        ? "activating"
        : state?.lastExit
          ? "failed"
          : "inactive",
    atBoot: entry?.code === 0,
    restarts: state?.restarts ?? 0,
    ...(state?.lastExit !== undefined ? { lastExit: state.lastExit } : {}),
  };
}

/** Where Git and Claude Code are when they were installed after this account logged on. */
function nodeEnvironment(extra: Record<string, string>): Record<string, string | undefined> {
  const { PATH, Path, ...rest } = process.env;
  const git = gitBash();
  const path = [
    PATH ?? Path ?? "",
    ...("git" in git ? [dirname(git.git)] : []),
    join(homedir(), ".local", "bin"),
  ];
  return { ...rest, PATH: path.filter(Boolean).join(";"), ...extra };
}

/** Keeps one earlier log, so that it never grows without end. */
function openLog(home: string): number {
  const path = logPath(home);
  try {
    if (statSync(path).size > MAX_LOG) {
      rmSync(`${path}.1`, { force: true });
      renameSync(path, `${path}.1`);
    }
  } catch {
    // None yet.
  }
  return openSync(path, "a", 0o600);
}

/** What the logon starts: runs the node, again whenever it ends, until only its operator can fix it. */
export async function supervise(home: string, stopOn: number): Promise<number> {
  const service = await installedAt(home);
  if (!service) return 1;
  const self = rootOf(process.pid);
  if (!self) return 1;
  const before = await read(watchedPath(home), watched);
  if (isUp(before?.supervisor)) return 0;
  // One whose supervisor was ended goes on alone, and would hold the node's home.
  await end(before?.node);
  let state: Watched = { supervisor: self, restarts: 0 };
  const save = () => writePrivateFile(watchedPath(home), JSON.stringify(state)).catch(() => {});
  for (;;) {
    let code = 1;
    const log = openLog(home);
    try {
      const proc = Bun.spawn(service.command, {
        cwd: home,
        env: nodeEnvironment(service.env),
        windowsHide: true,
        stdio: ["ignore", log, log],
      });
      const node = rootOf(proc.pid);
      state = { ...state, ...(node ? { node } : {}) };
      await save();
      code = await proc.exited;
    } catch {
      // An update may be changing which version is in use: tried again below.
    } finally {
      closeSync(log);
    }
    state = { supervisor: self, restarts: state.restarts + 1, lastExit: code };
    await save();
    if (code === stopOn) return code;
    await Bun.sleep(AGAIN_MS);
  }
}
