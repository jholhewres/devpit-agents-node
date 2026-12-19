import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const open = new Set<string>();
/** Also what a test closed to its owner. Never given a link: chmod would follow it. */
const remove = (dirs: Iterable<string>) => {
  const all = [...dirs];
  if (!all.length) return;
  Bun.spawnSync(["chmod", "-R", "u+rwX", "--", ...all], { stderr: "ignore" });
  Bun.spawnSync(["rm", "-rf", "--", ...all], { stderr: "ignore" });
};
const interrupted = () => {
  remove(open);
  process.exit(1);
};
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
/** A pid says which process only beside its namespace: a container may share this folder. */
const space = (() => {
  try {
    return /\d+/.exec(readlinkSync("/proc/self/ns/pid"))?.[0] ?? "0";
  } catch {
    return "0";
  }
})();
/** A folder of this account's, and no other's to write in. */
const ours = (path: string) => {
  const is = lstatSync(path, { throwIfNoEntry: false });
  return is?.isDirectory() === true && is.uid === process.getuid?.() && (is.mode & 0o077) === 0;
};
const swept = new Set<string>();
/** Removes the homes of tests that were killed: each names the process it was of. */
function sweep(prefix: string): void {
  if (swept.has(prefix)) return;
  swept.add(prefix);
  const dead = readdirSync(tmpdir()).filter((name) => {
    const [, pid, its] =
      (name.startsWith(prefix) && /^(\d+)-(\d+)-\w{6}$/.exec(name.slice(prefix.length))) || [];
    return its === space && !alive(Number(pid)) && ours(join(tmpdir(), name));
  });
  remove(dead.map((name) => join(tmpdir(), name)));
}

/**
 * A temporary node home, removed by the returned cleanup; by itself when its
 * test is interrupted, and by the next one when it was killed.
 */
export async function tempHome(
  prefix = "devpit-node-test-",
): Promise<{ home: string; cleanup: () => Promise<void> }> {
  sweep(prefix);
  // A Mac's temporary folder has a long name already, and a socket's path may have 103 characters.
  const whose = process.platform === "linux" ? `${process.pid}-${space}-` : "";
  const home = await mkdtemp(join(tmpdir(), `${prefix}${whose}`));
  if (!open.size) for (const signal of SIGNALS) process.on(signal, interrupted);
  open.add(home);
  return {
    home,
    cleanup: async () => {
      await rm(home, { recursive: true, force: true });
      open.delete(home);
      if (!open.size) for (const signal of SIGNALS) process.off(signal, interrupted);
    },
  };
}
