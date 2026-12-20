import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tryCanonical, within } from "../canonical.ts";
import { secretName } from "./secret-names.ts";

/** A folder looked into, and what of it may be opened. */
type Seen = {
  path: string;
  up: Seen | undefined;
  files: string[];
  below: Seen[];
  /** Something in it, at any depth, is not to be read, or it was not looked into. */
  withheld: boolean;
};

/** What is left to look through folders with, for one command. */
export type Looking = { names: number; end: number };
export const newLooking = (): Looking => ({ names: 300_000, end: Date.now() + 1500 });

/** Looked into last: much is in them, and little of it is asked for. */
const LATER = new Set(["node_modules", "vendor", "target", "dist", "build", ".venv", ".cache"]);

/** Whether git's settings here hold a password or a token, in an address or a header. */
function holdsLogin(config: string): boolean {
  try {
    return /https?:\/\/[^/\s"]*@|extraheader|password|token/i.test(readFileSync(config, "utf8"));
  } catch {
    return true;
  }
}

/** Git's own objects: named by their contents, so no name there says a thing. */
const isObjects = (path: string) => path.endsWith("/.git/objects");

/**
 * The paths below `roots` a command may read: whole folders where nothing in
 * them has a secret's name, else the files one by one. The first roots are
 * looked into first; what is not reached in time is left out, never let in.
 */
export function readableIn(
  roots: string[],
  left = newLooking(),
): { open: string[]; whole: boolean } {
  const open: string[] = [];
  const known = new Map<string, Seen>();
  const away = new Set<string>();
  const tops: Seen[] = [];
  let whole = true;
  const look = (seen: Seen): Seen[] => {
    if (isObjects(seen.path)) return [];
    let entries: Dirent[] = [];
    if (left.names > 0 && Date.now() < left.end)
      try {
        entries = readdirSync(seen.path, { withFileTypes: true });
      } catch {
        seen.withheld = true;
      }
    else {
      whole = false;
      seen.withheld = true;
    }
    left.names -= entries.length;
    for (const entry of entries) {
      const path = join(seen.path, entry.name);
      if (entry.isDirectory()) {
        const done = known.get(path);
        if (done) {
          // Looked into already, as a root named before this one.
          seen.below.push(done);
          done.up = seen;
        } else if (secretName(join(entry.name, "x"))) seen.withheld = true;
        else seen.below.push(folder(path, seen));
      } else if (entry.isSymbolicLink()) {
        // A search opens it by this name: what it leads to is that secret.
        if (secretName(entry.name)) away.add(tryCanonical(path) ?? path);
      } else if (
        !entry.isFile() ||
        secretName(entry.name) ||
        (entry.name === "config" && /\/\.git(?:\/|$)/.test(seen.path) && holdsLogin(path))
      )
        seen.withheld = true;
      else seen.files.push(path);
    }
    return seen.below.filter((one) => !known.has(one.path));
  };
  const folder = (path: string, up?: Seen): Seen => ({
    path,
    up,
    files: [],
    below: [],
    withheld: false,
  });
  for (const root of roots) {
    if (known.has(root) || secretName(join(root, "x"))) continue;
    const top = folder(root);
    tops.push(top);
    const now = [top];
    const later: Seen[] = [];
    for (let i = 0, j = 0; i < now.length || j < later.length; ) {
      const seen = (i < now.length ? now[i++] : later[j++]) as Seen;
      known.set(seen.path, seen);
      for (const below of look(seen))
        (LATER.has(below.path.slice(below.path.lastIndexOf("/") + 1)) ? later : now).push(below);
    }
  }
  for (const path of away)
    for (let up = known.get(dirname(path)) ?? known.get(path); up; up = up.up) up.withheld = true;
  for (const seen of known.values())
    if (seen.withheld) for (let up = seen.up; up; up = up.up) up.withheld = true;
  const tell = (seen: Seen) => {
    const pending = [seen];
    for (let one = pending.pop(); one; one = pending.pop()) {
      if (away.has(one.path)) continue;
      if (!one.withheld) open.push(one.path);
      else {
        for (const file of one.files) if (!away.has(file)) open.push(file);
        pending.push(...one.below);
      }
    }
  };
  // One that is inside another was told with it.
  for (const top of tops) if (!top.up) tell(top);
  return { open, whole };
}

/** What is at a path; nothing when none is, or when it goes through a file. */
function there(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** A folder that is there, by its real path, inside one of `allowed`. */
function allowedFolder(path: string, allowed: string[]): string | undefined {
  const real = tryCanonical(path);
  if (!real || !allowed.some((root) => within(real, root))) return undefined;
  for (let at = real; allowed.some((root) => within(at, root)); at = dirname(at)) {
    const found = there(at);
    if (found) return found.isDirectory() ? at : dirname(at);
    if (at === dirname(at)) break;
  }
  return undefined;
}

/** More than a line of reads names. */
const MAX_NAMED = 300;

/** The paths a command line names by the look of them. */
const namedIn = (command: string, cwd: string, home: string) =>
  [...command.matchAll(/(?:~|\$HOME|\$\{HOME\}|\.\.)?\/[\p{L}\p{N}_.@+%~/-]*|\.\./gu)]
    .slice(0, MAX_NAMED)
    .map(([path]) => path.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home))
    .map((path) => (path.startsWith("/") ? path : join(cwd, path)));

/** The system's own, of which some is open and the rest is nobody's to ask for. */
const SYSTEMS = /^\/(?:dev|proc|sys|run|etc)(?:\/|$)/;

/**
 * The paths a command names that are in none of the folders open to it. Said
 * before it runs, as it may hide what it was refused; a word that only looks
 * like a path, or one that is not there, is left to the command.
 */
export function closedIn(
  command: string,
  at: { cwd: string; home: string; open: string[] },
): string[] {
  const closed = namedIn(command, at.cwd, at.home).flatMap((path) => {
    const real = tryCanonical(path);
    if (!real || real === "/" || SYSTEMS.test(real)) return [];
    // One that holds an open folder is on the way to it.
    if (at.open.some((root) => within(real, root) || within(root, real))) return [];
    return there(real) ? [path] : [];
  });
  return [...new Set(closed)].slice(0, 5);
}

/**
 * The folders a command line seems to be about, the deepest first. Only a
 * guess at where to look: whatever it says, nothing outside `allowed`
 * comes out, nor does a secret's name below them.
 */
export function rootsOf(
  command: string,
  at: { cwd: string; folder: string; allowed: string[]; home: string },
): string[] {
  const { cwd, folder, allowed, home } = at;
  const paths = [...new Set(namedIn(command, cwd, home))];
  const named = paths.flatMap((path) => allowedFolder(path, allowed) ?? []);
  const words = [...new Set(command.match(/[\p{L}\p{N}_.@+%-]+/gu) ?? [])].slice(0, MAX_NAMED);
  // `for r in api web; do ls /work/$r; done`: each name under each path, open itself or not.
  const bases = [...new Set([...paths.map((path) => path.replace(/\/+$/, "")), cwd])];
  const joined = bases.slice(0, 12).flatMap((base) =>
    words
      .filter((word) => !/^\.{1,2}$/.test(word))
      .map((word) => join(base, word))
      .filter((path) => there(path)?.isDirectory())
      .flatMap((path) => allowedFolder(path, allowed) ?? []),
  );
  const here = allowedFolder(cwd, allowed);
  const depth = (path: string) => path.split("/").length;
  // The deepest first: a folder above it may be too large to get to it in time.
  return [
    ...new Set([...joined, ...(here ? [here] : []), folder, ...gitOf(folder, allowed), ...named]),
  ]
    .filter((path) => tryCanonical(path) === path)
    .sort((a, b) => depth(b) - depth(a));
}

/** The repository a worktree's files are in, when it is in a folder allowed. */
function gitOf(folder: string, allowed: string[]): string[] {
  try {
    const led = /^gitdir: (.+)\n?$/.exec(readFileSync(join(folder, ".git"), "utf8"))?.[1];
    const common = led && /^(.+\/\.git)\/worktrees\/[^/]+$/.exec(led)?.[1];
    const real = common ? allowedFolder(common, allowed) : undefined;
    return real ? [real] : [];
  } catch {
    return [];
  }
}
