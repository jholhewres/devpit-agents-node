import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * An installed node: each version in its own folder, and `current` a link to
 * the one in use. The service, the sessions' hooks and the command on PATH all
 * go through the link, so an update is one rename and a rollback another.
 */
export type Layout = { root: string; versions: string; current: string; binary: string };

export const BINARY = "devpit-node";

export function layoutAt(root: string): Layout {
  const current = join(root, "current");
  return { root, versions: join(root, "versions"), current, binary: join(current, BINARY) };
}

/** The layout a binary runs from; undefined for a build or a checkout, which no update replaces. */
export function layoutOf(execPath: string): Layout | undefined {
  const root = /^(\/.*)\/(?:versions\/[^/]+|current)\/devpit-node$/.exec(execPath)?.[1];
  return root ? layoutAt(root) : undefined;
}

/** Whether this process is the compiled binary rather than bun running the source. */
export function isCompiled(main: string = Bun.main): boolean {
  return main.startsWith("/$bunfs/") || main.startsWith("B:\\~BUN");
}

/** How to run this node with a command: the installed or built binary, or bun with the entry file. */
export function selfCommand(...command: string[]): string[] {
  if (!isCompiled()) return [process.execPath, Bun.main, ...command];
  const installed = layoutOf(process.execPath)?.binary;
  return [installed && existsSync(installed) ? installed : process.execPath, ...command];
}
