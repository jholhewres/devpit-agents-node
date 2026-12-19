import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canonical } from "./canonical.ts";
import { windows } from "./windows/path.ts";
import { programPath } from "./windows/programs.ts";

/** The file of a repository that names a place not known to be on a drive here. */
class Away extends Error {
  constructor(
    readonly file: string,
    /** It is not known to: looking took too long, or there is too much to look at. */
    readonly spent = false,
  ) {
    super(`${file} names a place that is not on a drive of this computer.`);
  }
}

/** No file of git's that names a place is near this. */
const MAX_BYTES = 1024 * 1024;
const MAX_OUTPUT = 32 * 1024 * 1024;
/** An index is read whole: a very large project's is. */
const MAX_INDEX = 512 * 1024 * 1024;
const GIT_MS = 3000;
/** Git itself follows ten. */
const MAX_INCLUDES = 10;
/** Of one look: far more than a repository has. A git runs for each config. */
const MAX_CONFIGS = 64;
const MAX_FILES = 10_000;

/** Two separators begin a place of the network, and `\??\` is Windows' own way past a drive. */
const FAR = /^(?::\(optional\))?["']?(?:[\\/]{2}|[\\/]\?\?[\\/])/;
/** The same as a setting's value, where two alone may be a mark for comments. */
const FAR_VALUE = /^(?::\(optional\))?["']?(?:[\\/]{2,}[^\\/\s]|[\\/]\?\?[\\/])/;
/** Addresses, which git opens only when somebody fetches or pushes. */
const ADDRESS = /^(?:remote\..*\.(?:push)?url|submodule\..*\.url|url\..*|branch\..*|lfs\..*url)$/is;

const is = (path: string) => lstatSync(path, { throwIfNoEntry: false });

/** What a small file says; nothing when it is no file, undefined when it is too long to be one of git's. */
function textOf(path: string): string | undefined {
  const file = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const { size } = fstatSync(file);
    if (!fstatSync(file).isFile()) return "";
    if (size > MAX_BYTES) return undefined;
    const bytes = Buffer.alloc(size);
    return bytes.toString("utf8", 0, readSync(file, bytes, 0, size, 0));
  } finally {
    closeSync(file);
  }
}

/**
 * Where a path in a file of git's leads, with every link on its way read before
 * it is followed. Throws when that is not on a drive here, or when Windows and
 * git could take it for two places.
 */
function placeOf(base: string, path: string): string {
  if (FAR.test(path) || (windows && (/[<>"|?*]/.test(path) || /^[A-Za-z]:(?![\\/])/.test(path))))
    throw new Error("Not on a drive.");
  const real = canonical(resolve(base, path));
  const plain = isAbsolute(path)
    ? windows && /^[\\/]/.test(path)
      ? undefined
      : path
    : `${base}/${path}`;
  // After a link, `..` is one folder to git and another to Windows.
  if (path.includes("..") && plain && canonical(plain) !== real) throw new Error("Two places.");
  return real;
}

/** One look at a repository's own files; each is read once, and all of it has one limit of time. */
class Look {
  private readonly seen = new Set<string>();
  private configs = 0;
  private files = 0;

  constructor(private readonly until = Date.now() + GIT_MS) {}

  private spend(file: string): void {
    if (++this.files > MAX_FILES || this.configs > MAX_CONFIGS || Date.now() >= this.until)
      throw new Away(file, true);
  }

  private place(file: string, base: string, path: string): string {
    this.spend(file);
    try {
      return placeOf(base, path);
    } catch {
      throw new Away(file);
    }
  }

  private text(path: string): string {
    const said = textOf(this.place(path, dirname(path), path));
    if (said === undefined) throw new Away(path);
    return said;
  }

  private first(path: string): boolean {
    return !this.seen.has(path) && !!this.seen.add(path);
  }

  /** The `.git` of `at`, a folder or a file that names one; or `at` itself, which git takes for one when it looks so. */
  repository(at: string): void {
    const git = join(at, ".git");
    const found = is(git);
    if (found) {
      const real = this.place(git, at, git);
      if (is(real)?.isDirectory()) this.folder(real);
      else {
        const led = /^gitdir: (.*?)[\r\n]*$/s.exec(this.text(git))?.[1];
        if (led) this.folder(this.place(git, at, led));
      }
    }
    if (is(join(at, "HEAD")) && (is(join(at, "commondir")) || is(join(at, "objects"))))
      this.folder(at);
  }

  private folder(dir: string): void {
    if (!this.first(dir)) return;
    const file = join(dir, "commondir");
    const said = is(file) ? this.text(file).replace(/[\r\n]+$/, "") : "";
    const common = said ? this.place(file, dir, said) : dir;
    for (const each of new Set([dir, common])) {
      for (const name of ["HEAD", "index", "refs", "packed-refs", "logs", "info", "hooks"])
        if (is(join(each, name))) this.place(join(each, name), each, name);
      this.objects(join(each, "objects"));
      for (const name of ["config", "config.worktree"]) this.config(join(each, name), dir);
      this.worktrees(join(each, "worktrees"));
    }
  }

  /** Other repositories whose objects it borrows, and those that these do. */
  private objects(named: string): void {
    if (!is(named)) return;
    const dir = this.place(named, dirname(named), named);
    if (!this.first(dir)) return;
    const file = join(dir, "info", "alternates");
    if (!is(file)) return;
    for (const line of this.text(file).split("\n")) {
      if (!line || line.startsWith("#")) continue;
      // In quotes git reads escapes, which nobody needs for a plain folder.
      if (line.startsWith('"')) throw new Away(file);
      this.objects(this.place(file, dir, line));
    }
  }

  /** Git looks whether each worktree is still there. One on a drive taken out is no matter. */
  private worktrees(dir: string): void {
    if (!is(dir)) return;
    for (const name of readdirSync(this.place(dir, dirname(dir), dir)))
      for (const one of ["gitdir", "commondir"]) {
        const file = join(dir, name, one);
        this.spend(file);
        if (is(file) && FAR.test(this.text(file))) throw new Away(file);
      }
  }

  /** The config as git itself reads it, with nothing it includes followed before it is looked at. */
  private config(file: string, gitDir: string, depth = 0): void {
    if (!is(file)) return;
    const real = this.place(file, dirname(file), file);
    if (!this.first(`${depth} ${real}`)) return;
    this.configs++;
    this.spend(file);
    const program = programPath("git");
    if (!program || depth > MAX_INCLUDES) throw new Away(file);
    const ran = Bun.spawnSync(
      [program, "config", "--file", real, "--no-includes", "-z", "--list"],
      {
        // In no repository.
        cwd: windows ? dirname(program) : "/",
        windowsHide: true,
        stdin: "ignore",
        stderr: "ignore",
        timeout: Math.max(1, this.until - Date.now()),
        maxBuffer: MAX_OUTPUT,
      },
    );
    if (!ran.success || ran.stdout.length >= MAX_OUTPUT)
      throw new Away(file, Date.now() >= this.until);
    for (const entry of ran.stdout.toString().split("\0")) {
      const cut = entry.indexOf("\n");
      if (cut < 0) continue;
      const [key, value] = [entry.slice(0, cut), entry.slice(cut + 1)];
      if (/^include(?:if\..*)?\.path$/is.test(key)) {
        const path = value.replace(/^~(?=\/)/, () => homedir());
        // `%(prefix)` and another account's home are git's to tell.
        if (/^(?:~|%\(|:\()/.test(path)) throw new Away(file);
        this.config(this.place(file, dirname(file), path), gitDir, depth + 1);
      } else if (key === "core.worktree") this.place(file, gitDir, value);
      else if (FAR_VALUE.test(value) && !ADDRESS.test(key)) throw new Away(file);
    }
  }
}

/** The file that leads away, or undefined; anything that cannot be read counts as one that does. */
function look(at: string, how: (look: Look) => void, until?: number): Away | undefined {
  try {
    how(new Look(until));
    return undefined;
  } catch (error) {
    return error instanceof Away ? error : new Away(join(at, ".git"));
  }
}

/** Whether the `.git` at `root` is a file that names a folder no longer here, so git finds no repository. */
export function orphaned(root: string): boolean {
  try {
    const git = join(root, ".git");
    if (!is(git)?.isFile()) return false;
    const led = /^gitdir: (.*?)[\r\n]*$/s.exec(textOf(git) ?? "")?.[1];
    return !!led && !is(placeOf(root, led));
  } catch {
    return false;
  }
}

/**
 * Which file of the repositories `folder` is in names a place that is not on a
 * drive of this computer, or that cannot be told: no such place is looked at.
 * `up`: in the folders above too, where git looks for one.
 */
export const leadsAway = (folder: string, up = true): string | undefined =>
  look(folder, (one) => {
    for (let at = folder; ; at = dirname(at)) {
      one.repository(at);
      if (!up || at === dirname(at)) return;
    }
  })?.file;

/** `unknown`: there are too many folders to look in them all. */
export type Inside = { away: string } | "clear" | "unknown";

const MAX_FOLDERS = 100_000;
const WALK_MS = 5000;
const AT_ONCE = 32;
const SUBMODULES_MS = 15_000;

/** The folders of the submodules in the index; undefined when git does not tell them all. */
function submodulesOf(root: string): string[] | undefined {
  const program = programPath("git");
  if (!program) return undefined;
  const told = Bun.spawnSync(
    [program, "--no-pager", "-c", "core.fsmonitor=false", "ls-files", "--stage", "-z"],
    {
      cwd: root,
      windowsHide: true,
      stdin: "ignore",
      stderr: "ignore",
      timeout: GIT_MS,
      maxBuffer: MAX_INDEX,
    },
  );
  // With an index git cannot read it looks no further either, but that is not told from a slow one.
  if (!told.success || told.stdout.length >= MAX_INDEX) return undefined;
  const found: string[] = [];
  for (let at = 0; at < told.stdout.length; ) {
    const end = told.stdout.indexOf(0, at);
    const entry = told.stdout.subarray(at, end < 0 ? undefined : end);
    at = end < 0 ? told.stdout.length : end + 1;
    if (entry.subarray(0, 7).toString() !== "160000 ") continue;
    const text = entry.toString();
    found.push(text.slice(text.indexOf("\t") + 1));
  }
  return found;
}

/**
 * The same of the repositories kept inside the one at `root`, its submodules or
 * not: a mere `git status` opens what each says. To be asked of a `root` that
 * leads nowhere else itself.
 */
export async function leadsAwayInside(
  root: string,
  { folders = MAX_FOLDERS, ms = WALK_MS, submodules: forThem = SUBMODULES_MS } = {},
): Promise<Inside> {
  if (!is(join(root, ".git"))) return "clear";
  // The rest of the node goes on between one and the next.
  const check = async (at: string, until: number) => {
    await new Promise((go) => setImmediate(go));
    return look(at, (one) => one.repository(at), Math.min(Date.now() + GIT_MS, until));
  };
  const submodules = orphaned(root) ? [] : submodulesOf(root);
  if (!submodules) return { away: join(root, ".git", "index") };
  // Git looks in each of these whatever it is told, so none is left out.
  const last = Date.now() + forThem;
  for (const path of submodules) {
    const away = await check(join(root, path), last);
    if (away) return { away: away.file };
  }
  const left = [root];
  const until = Date.now() + ms;
  let seen = 0;
  while (left.length) {
    const some = left.splice(-AT_ONCE);
    seen += some.length;
    if (seen > folders || Date.now() > until) return "unknown";
    const listed = await Promise.all(
      // One that cannot be listed, git cannot look in either.
      some.map((dir) => readdir(dir, { withFileTypes: true }).catch(() => [])),
    );
    for (const [i, entries] of listed.entries()) {
      const dir = some[i] as string;
      const named = (name: string) => entries.some((e) => e.name.toLowerCase() === name);
      if (dir !== root && (named(".git") || (named("head") && named("commondir")))) {
        const away = await check(dir, until);
        if (away) return away.spent ? "unknown" : { away: away.file };
      }
      for (const entry of entries)
        if (entry.isDirectory() && entry.name.toLowerCase() !== ".git")
          left.push(join(dir, entry.name));
    }
  }
  return "clear";
}

/** Both, where they matter: in another system such a path is one of its own disk. */
export const gitAway = (folder: string, up = true): string | undefined =>
  windows ? leadsAway(folder, up) : undefined;
export const gitAwayInside = async (root: string): Promise<Inside> =>
  windows ? leadsAwayInside(root) : "clear";
