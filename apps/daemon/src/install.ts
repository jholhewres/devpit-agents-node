import { existsSync, realpathSync } from "node:fs";
import { readlink, rename, rm, symlink, unlink } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * An installed node: each version in its own folder, and `current` a link to
 * the one in use. The service, the sessions' hooks and the command on PATH all
 * go through the link, so an update is one rename and a rollback another.
 */
export type Layout = { root: string; versions: string; current: string; binary: string };

const windows = process.platform === "win32";

export const BINARY = windows ? "devpit-node.exe" : "devpit-node";

export function layoutAt(root: string): Layout {
  const current = join(root, "current");
  return { root, versions: join(root, "versions"), current, binary: join(current, BINARY) };
}

/** The layout a binary runs from; undefined for a build or a checkout, which no update replaces. */
export function layoutOf(execPath: string): Layout | undefined {
  const found = windows
    ? /^([A-Za-z]:\\.*)\\(?:versions\\[^\\]+|current)\\devpit-node\.exe$/i
    : /^(\/.*)\/(?:versions\/[^/]+|current)\/devpit-node$/;
  const root = found.exec(execPath)?.[1];
  return root ? layoutAt(root) : undefined;
}

/** Whether this process is the compiled binary rather than bun running the source. */
export function isCompiled(main: string = Bun.main): boolean {
  // Bun names its drive of Windows with either slash.
  return main.startsWith("/$bunfs/") || /^B:[\\/]~BUN[\\/]/i.test(main);
}

/** How to run this node with a command: the installed or built binary, or bun with the entry file. */
export function selfCommand(...command: string[]): string[] {
  if (!isCompiled()) return [process.execPath, Bun.main, ...command];
  const installed = layoutOf(process.execPath)?.binary;
  return [installed && existsSync(installed) ? installed : process.execPath, ...command];
}

/**
 * The same, for what must never find the link gone: a session's guard, its MCP
 * proxy and its terminal. Windows changes a link in two steps, so there it is
 * the version's own file, which stays while one of them runs.
 */
export function pinnedCommand(...command: string[]): string[] {
  if (!windows || !isCompiled()) return selfCommand(...command);
  return [realpathSync.native(process.execPath), ...command];
}

/** The version `current` points at. */
export async function inUse(layout: Layout): Promise<string | undefined> {
  return readlink(layout.current).then(
    (to) => basename(to),
    () => undefined,
  );
}

/** Points `current` at a version, in one rename; on Windows, where a link is not replaced, in two. */
export async function use(layout: Layout, version: string): Promise<void> {
  const link = join(layout.root, `.current-${process.pid}`);
  await rm(link, { force: true });
  if (!windows) {
    await symlink(join("versions", version), link);
    return rename(link, layout.current);
  }
  await symlink(join(layout.versions, version), link, "junction");
  const before = await readlink(layout.current).catch(() => undefined);
  if (before !== undefined) await unlink(layout.current);
  // An antivirus may hold it for a moment.
  for (let left = 20; ; left--)
    try {
      return await rename(link, layout.current);
    } catch (error) {
      if (left) {
        await Bun.sleep(100);
        continue;
      }
      await unlink(link).catch(() => {});
      // Without the link nothing would start at the next logon.
      if (before !== undefined) await symlink(before, layout.current, "junction");
      throw error;
    }
}
