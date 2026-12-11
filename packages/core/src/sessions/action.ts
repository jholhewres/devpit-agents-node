import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  type Stats,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AskAction } from "@devpit/protocol";
import { tryCanonical, within } from "../allowlist.ts";
import type { ParsedAsk } from "./ask.ts";
import { inside, readsInside, words } from "./guard.ts";

/**
 * A tool call Claude Code asked permission for, as its PermissionRequest hook
 * reported it: the tool, the fields of its input the node reads, and the
 * folder it runs in. Exact, unlike the screen, which a command can draw on.
 */
export type ToolRequest = {
  tool: string;
  input: Record<string, string>;
  cwd: string;
};

/** What a prompt would let happen, and whether an agent may approve it for the operator. */
export type AskReading = { action: AskAction; approvable: boolean };

const BASH = "Bash";
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const READS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);

/** The separator Claude Code draws around a command or a diff. */
const SEPARATOR = /^╌{8,}$/;

const TEST =
  /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|check|lint|typecheck)(?::[\w-]+)?|bun test|pytest|python3? -m pytest|go (?:test|vet)|cargo (?:test|check|clippy)|make (?:test|check|lint))(?: |$)/;
const DEPLOY_NAMES =
  /^(?:kubectl|helm|terraform|pulumi|fly|flyctl|vercel|netlify|wrangler|firebase|serverless|sls|ansible-playbook|eb|cap)$|deploy|release|publish/;
const PRODUCTION_NAMES = /^(?:ssh|scp|sftp|rsync|mosh|telnet|ftp)$/;
const DESTRUCTIVE_NAMES = /^(?:rm|rmdir|shred|truncate|dd|mkfs\S*|chown|sudo|su|doas|pkexec)$/;
const DESTRUCTIVE_GIT =
  /^git (?:reset --hard|clean|checkout --|restore|branch -D|stash (?:drop|clear)|filter-branch|update-ref -d)/;
/** Named anywhere in a command, the worst of these is what it is. */
const ANYWHERE: [RegExp, AskAction["kind"]][] = [
  [/\bgit\s+push\b/, "push"],
  [/\bgh\s+pr\b/, "pr"],
  [
    /\b(?:kubectl|helm|terraform|vercel|netlify|wrangler|flyctl|deploy|publish)\b|\bdocker\s+push\b/,
    "deploy",
  ],
  [/\b(?:ssh|scp|sftp|rsync)\b/, "production"],
  [
    /\b(?:rm|rmdir|shred|dd|mkfs\S*|sudo|su|doas|pkexec)\b|\bgit\s+(?:reset\s+--hard|clean)\b/,
    "destructive",
  ],
];
/** Files in the folder that configure tools or steer agents: an edit there runs or says more than it shows. */
const STEERING_FILES = /^(?:CLAUDE|AGENTS)(?:\.local)?\.md$/i;

/** Text the wire carries as a label: no control, format or separator character, bounded. */
function summaryOf(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);
}

/** The kind of a command: a plain one by its name, raised by anything critical it names. */
export function commandKind(command: string): AskAction["kind"] {
  const plain = command.trim();
  const worst = ANYWHERE.find(([re]) => re.test(plain))?.[1];
  const argv = words(plain);
  if (!argv) return worst ?? "other";
  const [name = "", sub = ""] = argv;
  const head = argv.slice(0, 3).join(" ");
  if (name === "git" && sub === "push") return "push";
  if (name === "gh" && sub === "pr") return "pr";
  if (
    DEPLOY_NAMES.test(name) ||
    /^(?:npm|pnpm|yarn|cargo|bun) publish$|^docker (?:push|login)$/.test(`${name} ${sub}`)
  )
    return "deploy";
  if (PRODUCTION_NAMES.test(name)) return "production";
  if (
    DESTRUCTIVE_NAMES.test(name) ||
    DESTRUCTIVE_GIT.test(head) ||
    (name === "chmod" && sub === "-R")
  )
    return "destructive";
  if (worst) return worst;
  if (name === "git" && sub === "commit") return "commit";
  if (TEST.test(argv.join(" "))) return "test";
  return "other";
}

/** Whether every word of a plain command that names a path lies in the folder. */
function argsInside(command: string, cwd: string, folder: string): boolean {
  const argv = words(command.trim());
  if (!argv || !inside(".", cwd, folder)) return false;
  return argv.slice(1).every((a) => {
    if (!a.startsWith("-")) return inside(a, cwd, folder);
    // A flag's value is a path too; one attached without `=` is not read apart.
    return a.includes("=") ? inside(a.slice(a.indexOf("=") + 1), cwd, folder) : !a.includes("/");
  });
}

/** How deep Claude Code follows imports, and how much the node reads to follow them. */
const IMPORT_DEPTH = 5;
const IMPORT_FILES = 256;
const IMPORT_BYTES = 256 * 1024;
/** Folders the node looks through for instruction files; past this it clears no edit. */
const WALK_DIRS = 4000;

/** Errors that mean a path holds nothing to read, as opposed to something the node cannot read. */
const ABSENT = new Set(["ENOENT", "ENOTDIR"]);

/** A file's identity, so another spelling of its name or a hard link to it is the same file. */
function identity(path: string): string | undefined {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}`;
  } catch {
    return undefined;
  }
}

/**
 * A path folded as a case-insensitive file system may see it: compatibility
 * Unicode form, then lower, upper and lower case again (`ß`, `ẞ` and `SS`
 * alike). Folding more than the file system does only makes more names match.
 */
const folded = (path: string) =>
  path.normalize("NFKC").toLowerCase().toUpperCase().toLowerCase().normalize("NFKC");

const isDirectory = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The folders under `root` (itself included), breadth first; links to folders
 * are followed only when `follow`, each path walked (two links to one
 * folder are two paths), a link back into its own branch cut. False once
 * `budget` folders have been read, or when a folder that is there cannot be listed.
 */
function walk(
  root: string,
  budget: { dirs: number },
  enter: (name: string) => boolean,
  visit: (path: string, entry: Dirent, folder: boolean) => void,
  follow = false,
): boolean {
  const queue: { dir: string; above: Set<string> }[] = [{ dir: root, above: new Set() }];
  while (queue.length) {
    if (budget.dirs-- <= 0) return false;
    const { dir, above: parents } = queue.shift() ?? { dir: "", above: new Set<string>() };
    let above = parents;
    if (follow) {
      const real = tryCanonical(dir);
      if (!real) return false;
      if (above.has(real)) continue;
      above = new Set([...above, real]);
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (ABSENT.has((error as NodeJS.ErrnoException).code ?? "")) continue;
      return false;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const folder = entry.isDirectory() || (follow && entry.isSymbolicLink() && isDirectory(path));
      if (folder && enter(entry.name)) queue.push({ dir: path, above });
      visit(path, entry, folder);
    }
  }
  return true;
}

/**
 * A `.claude` folder's instruction files: its CLAUDE.md and every rule under
 * `rules/`, links followed, as Claude Code loads them.
 */
function claudeFolder(dir: string, budget: { dirs: number }): string[] | undefined {
  const found = [join(dir, "CLAUDE.md")];
  const done = walk(
    join(dir, "rules"),
    budget,
    () => true,
    (path, entry, folder) => {
      if (!folder && /\.md$/i.test(entry.name)) found.push(path);
    },
    true,
  );
  return done ? found : undefined;
}

/** How deep the node looks inside a dot folder for links out of it. */
const DOT_DEPTH = 4;

/**
 * Where the dot entry at `path` (`.claude`, `.git`, `.husky`...) leads: its own
 * target when it is a link, and the targets of the links inside it, down to
 * DOT_DEPTH (git's object store, which holds no links, not walked). A linked
 * folder inside `root` is looked through too. A tool reads its config through
 * them, so a plain name there is the config too. False when the node could
 * not look through it.
 */
function dotTargets(path: string, root: string, budget: { dirs: number }, out: string[]): boolean {
  const queue: { dir: string; depth: number }[] = [];
  const seen = new Set<string>();
  /** Records where a link leads, and queues the folder it leads to. */
  const follow = (link: string, depth: number) => {
    const real = tryCanonical(link);
    if (real) {
      out.push(real);
      if (depth < DOT_DEPTH && within(real, root) && isDirectory(real))
        queue.push({ dir: real, depth });
      return true;
    }
    // A dangling link: the file it names would be the config once written.
    try {
      const to = readlinkSync(link);
      const named = isAbsolute(to) ? to : join(dirname(link), to);
      const parent = tryCanonical(dirname(named));
      out.push(parent ? join(parent, basename(named)) : named);
      return true;
    } catch {
      return false;
    }
  };
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    return ABSENT.has((error as NodeJS.ErrnoException).code ?? "");
  }
  if (stat.isSymbolicLink()) {
    if (!follow(path, 0)) return false;
  } else if (stat.isDirectory()) queue.push({ dir: path, depth: 0 });
  for (let next = queue.shift(); next; next = queue.shift()) {
    const real = tryCanonical(next.dir) ?? next.dir;
    if (seen.has(real)) continue;
    seen.add(real);
    if (budget.dirs-- <= 0) return false;
    let entries: Dirent[];
    try {
      entries = readdirSync(next.dir, { withFileTypes: true });
    } catch (error) {
      if (ABSENT.has((error as NodeJS.ErrnoException).code ?? "")) continue;
      return false;
    }
    const git = basename(next.dir) === ".git";
    for (const entry of entries) {
      const child = join(next.dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (!follow(child, next.depth + 1)) return false;
      } else if (
        entry.isDirectory() &&
        next.depth + 1 < DOT_DEPTH &&
        entry.name !== "node_modules" &&
        !(git && (entry.name === "objects" || entry.name === "lfs"))
      )
        queue.push({ dir: child, depth: next.depth + 1 });
    }
  }
  return true;
}

/**
 * The folders whose Claude settings and dot entries are the folder's own: the
 * folder and, in a repository, those above it up to its root (where Claude
 * Code finds project settings), short of the operator's home, which holds
 * their own. Outside a repository, the folder alone.
 */
function projectDirs(folder: string, home: string): string[] {
  const homes = new Set([resolve(home), tryCanonical(home)]);
  const dirs: string[] = [];
  for (let dir = folder; !homes.has(dir); dir = dirname(dir)) {
    dirs.push(dir);
    if (present(join(dir, ".git"))) return dirs;
    if (dirname(dir) === dir) break;
  }
  return [folder];
}

/**
 * Every instruction file an agent working in the folder may load: those in
 * the folder at any depth (Claude Code loads a nested one when it works
 * there), in each folder above it, and the user's own, with the rules under
 * each `.claude/rules`; and where the folder's dot entries lead. Undefined
 * when there are too many folders to look through.
 */
function instructionFiles(
  folder: string,
  userDir: string,
  home: string,
): { files: string[]; dotTargets: string[] } | undefined {
  const budget = { dirs: WALK_DIRS };
  const dotBudget = { dirs: WALK_DIRS };
  // Links in the repository may lead into the folder from anywhere in it.
  const dirs = projectDirs(folder, home);
  const root = dirs[dirs.length - 1] ?? folder;
  const above = dirs.slice(1);
  const found: string[] = [];
  const targets: string[] = [];
  const claudeSeen = new Set<string>();
  /**
   * A `.claude` folder's files, each path once (the user's may also lie above
   * the folder). Two links to one folder are two paths: relative imports
   * resolve from each.
   */
  const claude = (dir: string) => {
    if (claudeSeen.has(dir)) return true;
    claudeSeen.add(dir);
    const files = claudeFolder(dir, budget);
    if (files) found.push(...files);
    return files !== undefined;
  };
  if (!claude(userDir)) return undefined;
  for (let dir = dirname(folder); ; dir = dirname(dir)) {
    for (const name of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"]) found.push(join(dir, name));
    if (!claude(join(dir, ".claude"))) return undefined;
    if (dirname(dir) === dir) break;
  }
  let complete = true;
  const done = walk(
    folder,
    budget,
    // Links to folders are not followed: the walk stays in the folder.
    (name) => !name.startsWith(".") && name !== "node_modules",
    (path, entry, isFolder) => {
      // A `.claude` that is a link is still the one Claude Code loads.
      if (entry.name.startsWith(".") && !dotTargets(path, root, dotBudget, targets))
        complete = false;
      if (entry.name === ".claude" && (isFolder || isDirectory(path))) {
        if (!claude(path)) complete = false;
      } else if (!isFolder && STEERING_FILES.test(entry.name)) found.push(path);
    },
  );
  if (!done || !complete) return undefined;
  // A dot entry above the folder, up to its repository's root, may lead into it too.
  for (const dir of above) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries)
      if (
        entry.name.startsWith(".") &&
        !dotTargets(join(dir, entry.name), root, dotBudget, targets)
      )
        return undefined;
  }
  return { files: found, dotTargets: targets };
}

const TRAILING = new Set(")]}>'\"`*_.,;:!?|");

/** A token without its trailing punctuation, in one pass from the end. */
function withoutTrailing(token: string): string {
  let end = token.length;
  while (end > 0 && TRAILING.has(token.charAt(end - 1))) end--;
  return token.slice(0, end);
}

/**
 * A small file's text: undefined when absent, null when it is there but the
 * node cannot read it whole. A FIFO or a device is never opened: reading one
 * could block or never end.
 */
function readSmall(file: string): string | undefined | null {
  let fd: number | undefined;
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > IMPORT_BYTES) return null;
    // Opened without blocking, and judged again on what was opened: it may have been swapped.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
    const buffer = Buffer.alloc(IMPORT_BYTES + 1);
    let length = 0;
    for (let n = 1; n > 0 && length < buffer.length; length += n)
      n = readSync(fd, buffer, length, buffer.length - length, null);
    if (length > IMPORT_BYTES) return null;
    return buffer.toString("utf8", 0, length);
  } catch (error) {
    return ABSENT.has((error as NodeJS.ErrnoException).code ?? "") ? undefined : null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The `@path` imports of an instruction file, resolved: every reading of each
 * `@` token (up to the next space, an escaped space kept, a `#fragment` or
 * trailing punctuation dropped), code included, so the node errs toward more
 * imports than Claude Code makes. Undefined when the file is there but the
 * node cannot read it whole.
 */
function importsOf(file: string, home: string): string[] | undefined {
  if (isDirectory(file)) return [];
  const text = readSmall(file);
  if (text === null) return undefined;
  if (text === undefined) return [];
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s([{<'"`*_>|,;:])@((?:\\ |[^\s])+)/g)) {
    const token = (m[1] ?? "").replace(/\\ /g, " ");
    for (const target of [
      token,
      token.replace(/#.*$/, ""),
      withoutTrailing(token),
      token.split(/[`'"()<>[\]{}#|*,;!?]/)[0] ?? "",
    ]) {
      if (!target) continue;
      if (target.startsWith("~/")) out.add(join(home, target.slice(2)));
      else out.add(isAbsolute(target) ? target : join(dirname(file), target));
    }
  }
  return [...out];
}

/**
 * The files the instruction files import, by folded name and by identity, and
 * where the folder's dot entries lead, by folded real path.
 */
type Imports = { names: Set<string>; ids: Set<string>; dotTargets: string[] };

/**
 * The files the instruction files pull in with `@path`, resolved and followed
 * as deep as Claude Code does: they steer agents as much as the instruction
 * files themselves. Undefined when the node could not look through them all.
 */
function imported(folder: string, userDir: string, home: string): Imports | undefined {
  const found = instructionFiles(folder, userDir, home);
  if (!found) return undefined;
  const roots = found.files;
  const imports: Imports = {
    names: new Set(),
    ids: new Set(),
    dotTargets: found.dotTargets.map(folded),
  };
  /** Protects a file under each of its names and its identity; its real path, or undefined. */
  const protect = (path: string) => {
    const real = tryCanonical(path);
    if (!real) return undefined;
    imports.names.add(folded(path));
    imports.names.add(folded(real));
    const id = identity(real);
    if (id) imports.ids.add(id);
    return real;
  };
  const followed = new Set<string>();
  /**
   * Queues a file to be read from the path that names it and from its real
   * path: its relative imports may resolve from either.
   */
  const follow = (path: string, real: string, into: string[]) => {
    for (const each of new Set([path, real])) {
      if (followed.has(each)) continue;
      followed.add(each);
      into.push(each);
    }
  };
  // An instruction file reached through a link steers at its real path too.
  let level: string[] = [];
  for (const root of roots) {
    const real = protect(root);
    if (!real) return undefined;
    follow(root, real, level);
  }
  let read = 0;
  for (let depth = 0; depth <= IMPORT_DEPTH && level.length; depth++) {
    const next: string[] = [];
    for (const file of level) {
      if (read++ >= IMPORT_FILES) return undefined;
      const targets = importsOf(file, home);
      if (!targets) return undefined;
      for (const target of targets) {
        const real = protect(target);
        if (!real) return undefined;
        follow(target, real, next);
      }
    }
    level = next;
  }
  return imports;
}

/**
 * Whether a path in the folder configures a tool or steers an agent: a dot
 * path, CLAUDE.md / AGENTS.md, a file an instruction file imports (matched by
 * identity and by its name in any case or Unicode form), a file a dot entry
 * leads to, or a file with another name (a hard link). Not cleared when the
 * node cannot tell.
 */
function steering(path: string, folder: string, userDir: string, home: string): boolean {
  // Both as named and as resolved: a link in the folder could lead to `.git/config`.
  const real = tryCanonical(path);
  const named = [path, ...(real ? [real] : [])].some(
    (p) =>
      relative(folder, p)
        .split(sep)
        .some((part) => part.startsWith(".")) || STEERING_FILES.test(basename(p)),
  );
  // A path the node cannot resolve is not cleared.
  if (named || !real) return true;
  if (!within(real, folder)) return false;
  // A hard link is the same file under a name the node cannot list: `.git/config` maybe.
  if (links(real) !== 1) return true;
  const imports = imported(folder, userDir, home);
  if (!imports) return true;
  const id = identity(real);
  const names = [folded(path), folded(real)];
  const under = (t: string) => (name: string) =>
    name === t || name.startsWith(t.endsWith(sep) ? t : t + sep);
  return (
    names.some((n) => imports.names.has(n)) ||
    (id !== undefined && imports.ids.has(id)) ||
    imports.dotTargets.some((t) => names.some(under(t)))
  );
}

const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** A file's link count: 1 for a file with one name, a folder or a file not there yet; undefined when unknown. */
function links(path: string): number | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.nlink : 1;
  } catch (error) {
    return ABSENT.has((error as NodeJS.ErrnoException).code ?? "") ? 1 : undefined;
  }
}

/**
 * Settings keys that make Claude Code run nothing. Any other key in the
 * folder's settings (hooks, a status line, helpers, env, MCP servers,
 * plugins...) may run the folder's code unasked. `permissions` is inert here:
 * at the levels where an agent answers a prompt the node's guard asks for
 * every command but a plain read and every tool it does not know, and its ask
 * beats an allow rule; at `auto` and `full` the level already runs commands
 * unasked.
 */
const INERT_SETTINGS = new Set([
  "$schema",
  "permissions",
  "model",
  "cleanupPeriodDays",
  "includeCoAuthoredBy",
  "attribution",
  "outputStyle",
  "language",
  "spinnerTipsEnabled",
  "alwaysThinkingEnabled",
  "respectGitignore",
  "companyAnnouncements",
  "disableAllHooks",
]);

/** Parsed JSON object from a small file: undefined when absent, null when unreadable or not an object. */
function jsonObject(file: string): Record<string, unknown> | undefined | null {
  const text = readSmall(file);
  if (text === undefined || text === null) return text;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const empty = (value: unknown) =>
  typeof value === "object" && value !== null && Object.keys(value).length === 0;

/**
 * Git config keys that name no program: what git, hosts and editors write in
 * a clone. The guard leaves git reads (status, diff, log, show) to the CLI,
 * and a config key can name a program one runs (textconv, fsmonitor, a hook
 * folder, a filter, a lazy fetch's remote command...), so any other key
 * counts as one that may. `submodule.*` is one of them: a status reads each
 * submodule under its own config, which the node does not look through.
 */
const QUIET_GIT_KEYS = [
  /^core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|eol|safecrlf|symlinks|quotepath|abbrev|longpaths|protectntfs|protecthfs)$/,
  /^remote\..+\.(?:url|pushurl|fetch|push|tagopt|prune|gh-resolved|skipdefaultupdate)$/,
  /^branch\..+\.(?:remote|merge|pushremote|rebase|description|vscode-merge-base|gh-merge-base|github-pr-owner-number|github-pr-base-branch)$/,
  /^user\.(?:name|email)$/,
  /^(?:pull\.(?:rebase|ff)|push\.(?:default|autosetupremote|followtags)|init\.defaultbranch|merge\.conflictstyle|rerere\.enabled|fetch\.prune|gc\.auto|gc\.autodetach|maintenance\.auto)$/,
];

/**
 * A git config file's keys, as git itself reads them: the file alone, its
 * includes named but not followed. Undefined when git cannot say.
 */
function gitConfigKeys(file: string): string[] | undefined {
  try {
    const out = execFileSync("git", ["config", "--file", file, "--name-only", "--list", "-z"], {
      // No repository, no other config: only this file is read.
      cwd: "/",
      env: { PATH: process.env.PATH ?? "", LC_ALL: "C" },
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\0").filter(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * Whether the repository's own git config may name a program a read runs.
 * True when the node cannot tell (a `.git` file it cannot follow, config git
 * cannot read).
 */
function gitRunsCode(root: string): boolean {
  const dotGit = join(root, ".git");
  if (!present(dotGit)) return false;
  let gitDir = dotGit;
  let common = dotGit;
  if (!isDirectory(dotGit)) {
    // A linked worktree or a submodule: `.git` names its own folder, and a
    // worktree's `commondir` the repository's, where the shared config is.
    const pointer = readSmall(dotGit);
    const named = typeof pointer === "string" ? /^gitdir: (.+)$/m.exec(pointer)?.[1] : undefined;
    if (!named) return true;
    gitDir = isAbsolute(named) ? named : join(root, named);
    const shared = readSmall(join(gitDir, "commondir"));
    if (shared === null) return true;
    const dir = shared?.trim();
    common = dir ? (isAbsolute(dir) ? dir : join(gitDir, dir)) : gitDir;
  }
  const files = new Set(
    [
      join(common, "config"),
      join(common, "config.worktree"),
      join(gitDir, "config.worktree"),
    ].filter(present),
  );
  for (const file of files) {
    const keys = gitConfigKeys(file);
    if (!keys?.every((key) => QUIET_GIT_KEYS.some((quiet) => quiet.test(key)))) return true;
  }
  return false;
}

/**
 * Whether the folder's own Claude settings or MCP servers may run its code
 * unasked, right after an edit or at the next session: any settings key but
 * the inert ones (an empty `hooks`, and plugins all turned off, count as
 * inert) in the folder or above it up to its repository's root, a `.mcp.json`
 * with servers in the folder or any folder above it, or the repository's git
 * config. True when the node cannot tell.
 */
function folderRunsCode(folder: string, home: string): boolean {
  const dirs = projectDirs(folder, home);
  if (gitRunsCode(dirs[dirs.length - 1] ?? folder)) return true;
  for (const dir of dirs) {
    for (const name of ["settings.json", "settings.local.json"]) {
      const settings = jsonObject(join(dir, ".claude", name));
      if (settings === undefined) continue;
      if (settings === null) return true;
      for (const [key, value] of Object.entries(settings)) {
        if (INERT_SETTINGS.has(key) || (key === "hooks" && empty(value))) continue;
        if (
          key === "enabledPlugins" &&
          typeof value === "object" &&
          value !== null &&
          Object.values(value).every((v) => v === false)
        )
          continue;
        return true;
      }
    }
  }
  // Claude Code may read a `.mcp.json` from any folder above, in a repository or not.
  const homes = new Set([resolve(home), tryCanonical(home)]);
  for (let dir = folder; ; dir = dirname(dir)) {
    const mcp = jsonObject(join(dir, ".mcp.json"));
    if (
      mcp === null ||
      (mcp !== undefined && mcp.mcpServers !== undefined && !empty(mcp.mcpServers))
    )
      return true;
    if (homes.has(dir) || homes.has(dirname(dir)) || dirname(dir) === dir) return false;
  }
}

/**
 * What a permission request would let happen, from Claude Code's own report of
 * the call, and whether an agent may approve it for the operator. An agent may
 * approve only what runs nothing the session could have written: a read-only
 * command other than git (whose repository config can run programs), a read,
 * or an edit, in the folder, of a file that neither configures a tool nor
 * steers an agent. Tests and commits run the session's own code and hooks, so
 * they go to the operator, like every critical action.
 */
export function classifyRequest(
  request: ToolRequest,
  folder: string,
  userDir = join(homedir(), ".claude"),
  /** The operator's home: its own settings are theirs, never the folder's. */
  home = homedir(),
): AskReading {
  const { tool, input, cwd } = request;
  if (tool === BASH) {
    const command = input.command ?? "";
    let kind = commandKind(command);
    if (kind === "other" && readsInside(command, cwd, folder)) kind = "read";
    const inScope = argsInside(command, cwd, folder);
    const program = words(command.trim())?.[0];
    return {
      action: { kind, inScope, summary: summaryOf(command) },
      approvable: kind === "read" && inScope && program !== "git",
    };
  }
  const path = input.file_path ?? input.notebook_path ?? input.path ?? "";
  if (EDITS.has(tool) || READS.has(tool)) {
    const resolved = path && (isAbsolute(path) ? path : join(cwd, path));
    const inScope = resolved !== "" && inside(resolved, cwd, folder);
    const kind = EDITS.has(tool) ? "edit" : "read";
    // A search reaches past its path through its pattern: never cleared here.
    const search = tool === "Glob" || tool === "Grep";
    return {
      action: { kind, inScope, summary: summaryOf(`${tool} ${path}`) },
      approvable:
        inScope &&
        !search &&
        !(
          kind === "edit" &&
          (steering(resolved, folder, userDir, home) || folderRunsCode(folder, home))
        ),
    };
  }
  return { action: { kind: "other", inScope: false, summary: summaryOf(tool) }, approvable: false };
}

/** The lines of a dialog's body between its two separators, or none unless there are exactly two. */
function between(body: string[]): string[] | undefined {
  const seps = body.flatMap((l, i) => (SEPARATOR.test(l) ? [i] : []));
  if (seps.length !== 2) return undefined;
  const [from = 0, to = 0] = seps;
  return body.slice(from + 1, to);
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");

/**
 * Whether the dialog on screen shows this request: for a command, exactly its
 * lines between the separators under a "Bash command" header; for a file, its
 * path under the file header. Anything else does not bind, so the prompt reads
 * as `other` and goes to the operator.
 */
export function renders(ask: ParsedAsk, request: ToolRequest): boolean {
  const [header = "", ...rest] = ask.body.filter(Boolean);
  if (request.tool === BASH) {
    const shown = /^Bash command$/i.test(header) ? between(ask.body) : undefined;
    return shown !== undefined && lines(shown.join("\n")) === lines(request.input.command ?? "");
  }
  if (EDITS.has(request.tool)) {
    const path = request.input.file_path ?? request.input.notebook_path ?? "";
    const shown = rest[0] ?? "";
    return (
      /^(?:Create|Edit|Overwrite|Write) file$/i.test(header) &&
      path !== "" &&
      shown !== "" &&
      (isAbsolute(shown) ? shown : join(request.cwd, shown)) === path
    );
  }
  return false;
}

/** The reading of a dialog no request binds to: `other`, its question only, never text the session drew. */
export function unboundReading(ask: ParsedAsk): AskReading {
  return {
    action: { kind: "other", inScope: false, summary: summaryOf(ask.question) },
    approvable: false,
  };
}

/**
 * The permission requests a session's CLI reported, and which dialog each may
 * be. Claude Code reports a request just before it shows its dialog, one at a
 * time, so a dialog is read from the newest request only, once, and only from
 * one that came after the previous dialog left the screen: an older request
 * can never lend its reading to a dialog that happens to show its text.
 */
export class PermissionRequests {
  /** Only the newest counts; `request` is missing when the CLI's report could not be read. */
  private newest?: { request?: ToolRequest; at: number; taken: boolean };
  private after = 0;

  /** A report; one that could not be read still replaces the one before, and binds nothing. */
  add(request: ToolRequest | undefined, at = Date.now()): void {
    this.newest = { ...(request ? { request } : {}), at, taken: false };
  }

  /** A dialog was on screen until `at`: no request from before then is a later dialog's. */
  closeBefore(at: number): void {
    this.after = Math.max(this.after, at);
  }

  /** The turn is over: every request is resolved. */
  clear(at = Date.now()): void {
    this.newest = undefined;
    this.closeBefore(at);
  }

  /** The newest request, if it is new since the last dialog and this dialog shows it; taken once. */
  take(ask: ParsedAsk): ToolRequest | undefined {
    const newest = this.newest;
    if (!newest?.request || newest.taken || newest.at <= this.after) return undefined;
    if (!renders(ask, newest.request)) return undefined;
    newest.taken = true;
    return newest.request;
  }
}
