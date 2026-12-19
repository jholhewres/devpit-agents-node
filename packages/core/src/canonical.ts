import { lstatSync, readdirSync, readlinkSync, statfsSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";
import { windows, windowsCanonical, windowsFrom } from "./windows/path.ts";

const MAX_LINKS = 40;
/** Names that may still be looked at, for one path or for several judged together. */
export type Budget = { names: number };
/** Far more than any real path has, its links' own names included. */
export const newBudget = (): Budget => ({ names: 4096 });

/** Whether a canonical path is another, or inside it; `/` holds every path, on Windows every drive. */
export function within(child: string, parent: string): boolean {
  if (child === parent || parent === "/") return true;
  const base = parent.endsWith("/") ? parent : `${parent}/`;
  return child.startsWith(base);
}

/** The names of a path, in either of the ways Windows writes one. */
export const namesIn = (path: string) => path.split(windows ? /[\\/]/ : "/");

/** Whether a canonical path is all of a disk. */
export const isRoot = (path: string) => path === "/" || (windows && /^[A-Z]:\/$/.test(path));

/** A path as a program in `cwd` takes it, not resolved. */
export const from = (cwd: string, path: string) =>
  windows ? windowsFrom(cwd, path) : isAbsolute(path) ? path : `${cwd}/${path}`;

const parts = (path: string) => path.split("/").filter((part) => part && part !== ".");

/** The second name Windows may give a file: `ENV~1` for `.env`. */
const SHORT = /~\d/;
/** How Linux names the type of a Windows disk: 9p and virtiofs (FUSE) in WSL 2, wslfs in WSL 1. */
const WINDOWS = new Set([0x01021997, 0x65735546, 0x53464846]);
const onWindowsDisk = (folder: string) => WINDOWS.has(statfsSync(folder).type);
/** Past this many names a folder is not searched for a file's long one. */
const MAX_LISTED = 5000;

/** The name a folder lists a file by, when it opens by a short one too. Throws when it cannot be told. */
function longName(folder: string, name: string): string {
  const listed = readdirSync(folder);
  if (listed.includes(name)) return name;
  if (listed.length <= MAX_LISTED) {
    const { dev, ino } = lstatSync(join(folder, name), { bigint: true });
    const same = listed.filter((one) => {
      const is = lstatSync(join(folder, one), { bigint: true, throwIfNoEntry: false });
      return is?.ino === ino && is.dev === dev;
    });
    // Two names of one file: which of them was meant is not known.
    if (same.length === 1) return same[0] as string;
  }
  throw new Error(`Cannot tell the long name of ${join(folder, name)}.`);
}

/**
 * Resolves a path the way the kernel would: one name at a time, following
 * every symlink, including a dangling one, and applying `..` to the folder
 * reached so far. The part past the first missing name is kept as written.
 * Throws past 40 links or the budget of names, and on a `..` after a missing name: the kernel could
 * resolve that only once the name exists, through links not known now.
 * On Windows the answer is `C:/Users/ana/work`, and any path that is not plain throws.
 */
export function canonical(path: string, budget = newBudget()): string {
  if (windows) return windowsCanonical(path, budget, MAX_LINKS);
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
      real = SHORT.test(name) && onWindowsDisk(real) ? join(real, longName(real, name)) : next;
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

/**
 * On Windows, a path resolved, every folder a name of it was looked up in, and
 * which of them held a link it goes through.
 */
export function foldersOn(path: string): { real: string; folders: string[]; linked: Set<string> } {
  const folders = new Set<string>();
  const linked = new Set<string>();
  const real = windowsCanonical(path, newBudget(), MAX_LINKS, (folder, link) => {
    folders.add(folder);
    if (link) linked.add(folder);
  });
  return { real, folders: [...folders], linked };
}
