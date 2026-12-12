import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

const MAX_LINKS = 40;
/** Names that may still be looked at, for one path or for several judged together. */
export type Budget = { names: number };
/** Far more than any real path has, its links' own names included. */
export const newBudget = (): Budget => ({ names: 4096 });

export function within(child: string, parent: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(base);
}

const parts = (path: string) => path.split("/").filter((part) => part && part !== ".");

/**
 * Resolves a path the way the kernel would: one name at a time, following
 * every symlink, including a dangling one, and applying `..` to the folder
 * reached so far. The part past the first missing name is kept as written.
 * Throws past 40 links or the budget of names, and on a `..` after a missing name: the kernel could
 * resolve that only once the name exists, through links not known now.
 */
export function canonical(path: string, budget = newBudget()): string {
  const pending = parts(isAbsolute(path) ? path : `${process.cwd()}/${path}`);
  let real: string = sep;
  let missing = false;
  let links = 0;
  while (pending.length) {
    const name = pending.shift() as string;
    if (--budget.names < 0) throw new Error("The path is too long to resolve.");
    if (name === "..") {
      if (missing) throw new Error("A `..` after a missing folder cannot be resolved.");
      real = dirname(real);
      continue;
    }
    const next = join(real, name);
    if (missing) {
      real = next;
      continue;
    }
    let link = false;
    try {
      link = lstatSync(next).isSymbolicLink();
    } catch (error) {
      // Only a name that is not there is missing; a folder it cannot search hides links.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new Error(`Cannot resolve ${next}.`);
      missing = true;
      real = next;
      continue;
    }
    if (!link) {
      real = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error("Too many symbolic links.");
    const target = readlinkSync(next);
    pending.unshift(...parts(target));
    if (isAbsolute(target)) real = sep;
  }
  return real;
}

/** A canonical path, or why it cannot be resolved. */
export function resolveOrWhy(path: string, budget?: Budget): { real: string } | { why: string } {
  try {
    return { real: canonical(path, budget) };
  } catch (error) {
    return { why: (error as Error).message };
  }
}

/** A canonical path, or undefined when it cannot be resolved. */
export function tryCanonical(path: string, budget?: Budget): string | undefined {
  const result = resolveOrWhy(path, budget);
  return "real" in result ? result.real : undefined;
}
