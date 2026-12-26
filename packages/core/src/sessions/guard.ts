import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join as joined, normalize, resolve } from "node:path";
import type { PermissionLevel } from "@devpit/protocol";
import { DEVPIT_MCP_NAME } from "@devpit/protocol/name";
import { type Budget, from, namesIn, newBudget, tryCanonical, within } from "../canonical.ts";
import { windows } from "../windows/path.ts";
import { mayRunPrograms } from "./git-programs.ts";
import { above, asLevel, switched } from "./levels.ts";
import { partsOf } from "./line.ts";
import { isBrought, makesCopy, mayReadUnasked, serversOf, unaskedTools } from "./mcp-reads.ts";
import {
  holdsLogin,
  newScan,
  type Scan,
  secretGlob,
  secretName,
  secretWithin,
} from "./secret-names.ts";

/**
 * The levels the guard holds. At `auto` and `full` the CLI decides alone: the
 * operator's own rules cannot loosen what is already unasked.
 */
export const GUARDED: readonly PermissionLevel[] = ["read-only", "ask", "default"];

/** Why a call is asked about, as a code: what the operator's screen says it with. */
export type GuardRule =
  | "command"
  | "edit"
  | "outside_folder"
  | "secret"
  | "web"
  | "other_server"
  | "tool";

export type GuardDecision = {
  decision: "allow" | "ask" | "deny";
  reason: string;
  rule?: GuardRule;
  /** What runs in place of the command asked for: the same one, closed in. */
  command?: string;
};

/** What a person lets a session that only reads be asked to open (`read_folders`). */
export type Openable = {
  home: string;
  /** The folders listed on this computer, and whether its common ones open too. */
  listed: readonly string[];
  automatic: boolean;
  /** The agent's own limits; none when it has none. */
  scope?: readonly string[] | undefined;
};

/** What Claude Code's PreToolUse hook gets on stdin, as far as the guard reads it. */
export type GuardInput = {
  level: PermissionLevel;
  /** The session's folder, resolved. */
  folder: string;
  /**
   * The node's allowed folders inside the agent's scope, resolved: at `ask` and
   * `default` a plain read there is not asked about, as in the session's own.
   */
  folders?: readonly string[];
  tool: string;
  toolInput: Record<string, unknown>;
  /** The CLI's working folder for this call. */
  cwd: string;
  /** The session's connections servers: the node itself holds their calls to an approval. */
  connections?: string[];
  /** Whether git may run a program of the repository at this folder; by default git is asked. */
  mayRun?: (root: string) => boolean;
  /** The session's own temporary folder: read unasked at every level. */
  temp?: string | undefined;
  /** The tools of other MCP servers a person let run unasked here, by their whole names. */
  mcpReads?: readonly string[] | undefined;
  /** The session only reads, and `folders` are all it may read, at any level. */
  onlyReads?: boolean | undefined;
  openable?: Openable | undefined;
  /** Its commands run closed in by the system; gives what runs for a command. */
  sealed?: ((command: string) => string) | undefined;
};

/** The tool a session that only reads asks for another folder with. */
export const READ_FOLDERS = `mcp__${DEVPIT_MCP_NAME}__read_folders`;

/** Built-in tools no session gets: the guard reads Bash, and PowerShell is another language. */
export const DENIED_TOOLS: readonly string[] = windows ? ["PowerShell"] : [];

const READS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const WEB = new Set(["WebFetch", "WebSearch"]);
/**
 * Claude Code's own tools that touch neither files nor programs: plans, its
 * task list, a background task's output or stop, and subagents, whose own
 * calls come back through this guard.
 */
const QUIET = new Set([
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "TaskOutput",
  "TaskStop",
  "BashOutput",
  "KillShell",
  "KillBash",
  "EnterPlanMode",
  "ExitPlanMode",
  "Agent",
  "Task",
  "ToolSearch",
  "AskUserQuestion",
]);

/**
 * Flags of a command that only change what it looks for or prints: none writes,
 * runs a program, follows links or takes a file the guard would not see.
 */
type Flags = {
  /** Short ones, that may be joined: `-la`. */
  short?: string;
  /** Short ones that take a number, which may be joined to them: `-n5`. */
  number?: string;
  /** Short ones that take a text that is no path, which may be joined to them: `-tts`. */
  text?: string;
  /** Long ones, by their whole name: a program takes the start of a name for it, the guard does not. */
  long?: string;
  /** Those of a single dash and a whole word, as `find` has. */
  word?: string;
  /** It prints what it is given, also what starts with a dash. */
  prints?: true;
  /** It opens no file: whatever it is given is a text. */
  texts?: true;
  /** The short one whose value is a single character, and no path: a separator. */
  separator?: string;
  /** Short ones whose value may be the next word. */
  valued?: string;
  /** It writes to a second file it names. */
  oneFile?: true;
};

/**
 * Commands that only read, with the flags known here, when every path they name
 * lies in the folder. Not `rg`: it opens each folder's ignore files, links too,
 * and prints the lines it cannot read as a pattern.
 */
const READ_ONLY: Record<string, Flags> = {
  ls: {
    short: "1ABCFGNQRSUXabcdghiklmnopqrstuvxZ",
    long: "all almost-all author classify color directory escape file-type format full-time group-directories-first hide-control-chars human-readable indicator-style inode literal no-group numeric-uid-gid quote-name recursive reverse show-control-chars si size sort time time-style width zero",
  },
  pwd: { short: "LP", long: "logical physical" },
  cat: {
    short: "AbeEnstTuv",
    long: "number number-nonblank show-all show-ends show-nonprinting show-tabs squeeze-blank",
  },
  head: { short: "qvz", number: "nc", long: "bytes lines quiet silent verbose zero-terminated" },
  // Not `-F` nor `--follow`, which open the name again later.
  tail: { short: "fqvz", number: "nc", long: "bytes lines quiet silent verbose zero-terminated" },
  wc: { short: "clLmw", long: "bytes chars lines max-line-length words" },
  grep: {
    short: "abcEFGhHiIlLnoPqrsTUvVwxyzZ",
    number: "ABCm",
    text: "e",
    long: "after-context basic-regexp before-context binary binary-files byte-offset color colour context count exclude exclude-dir extended-regexp files-with-matches files-without-match fixed-strings ignore-case include initial-tab invert-match line-buffered line-number line-regexp max-count no-filename no-ignore-case no-messages null null-data only-matching perl-regexp quiet recursive regexp silent text with-filename word-regexp",
  },
  // Not `-o`, `-T`, `--files0-from` nor `--compress-program`.
  sort: {
    short: "bcCdfghiMmnRrsuVz",
    text: "kt",
    separator: "t",
    valued: "k",
    long: "check dictionary-order field-separator general-numeric-sort human-numeric-sort ignore-case ignore-leading-blanks ignore-nonprinting key merge month-sort numeric-sort random-sort reverse stable unique version-sort zero-terminated",
  },
  uniq: {
    short: "cdDiuz",
    number: "fsw",
    long: "all-repeated check-chars count group ignore-case repeated skip-chars skip-fields unique zero-terminated",
    oneFile: true,
  },
  cut: {
    short: "nsz",
    text: "bcdf",
    separator: "d",
    valued: "bcf",
    long: "bytes characters complement delimiter fields only-delimited output-delimiter zero-terminated",
  },
  tr: { texts: true },
  tree: {
    // The value of `-P` and `-I` is the next word, never the rest of the group.
    short: "aACdDfFghiIJnNpPqQrsStuUvxX",
    number: "L",
    long: "device dirsfirst du filesfirst ignore-case inodes matchdirs noreport prune si sort",
  },
  stat: { short: "ft", text: "c", long: "file-system format printf terse" },
  file: {
    short: "0bhiknNrv",
    long: "brief extension keep-going mime mime-encoding mime-type no-dereference no-pad print0 raw version",
  },
  du: {
    short: "0abchkmsSx",
    number: "d",
    long: "all apparent-size block-size bytes exclude human-readable inodes max-depth null one-file-system separate-dirs si summarize time total",
  },
  echo: { prints: true },
  which: { short: "a", long: "all" },
  basename: { short: "az", text: "s", long: "multiple suffix zero" },
  dirname: { short: "z", long: "zero" },
  realpath: {
    short: "eLmPqsz",
    long: "canonicalize-existing canonicalize-missing logical no-symlinks physical quiet relative-base relative-to strip zero",
  },
  find: {
    word: "a amin and atime cmin ctime depth empty executable false group iname inum ipath iregex links ls maxdepth mindepth mmin mount mtime name newer nogroup not nouser o or path perm print print0 printf prune quit readable regex regextype size true type user wholename writable xdev",
  },
};

// On Windows these may be the system's own programs of the same name, which show or write other things.
if (windows) for (const name of ["find", "sort", "tree"]) delete READ_ONLY[name];

/** Those that tell names, sizes and the like, and never what is in a file. */
const NAMES_ONLY = new Set(
  "ls pwd tree stat file du echo which basename dirname realpath find wc".split(" "),
);

const DIFF = {
  short: "bpRsuwWz",
  number: "BCMU",
  text: "GS",
  long: "cached check color diff-algorithm diff-filter exit-code find-renames function-context ignore-all-space ignore-space-change merge-base name-only name-status no-color no-ext-diff no-patch no-renames no-textconv numstat patch quiet raw shortstat staged stat summary unified word-diff",
};
const LOG = {
  short: `${DIFF.short}cgi`,
  number: `${DIFF.number}n`,
  text: DIFF.text,
  long: `${DIFF.long} abbrev-commit after all author before branches date date-order decorate first-parent follow format graph grep left-right max-count merges no-decorate no-merges oneline pretty remotes reverse since skip tags topo-order until`,
};
/**
 * The git commands that only read, each with its own flags: a letter means
 * another thing in another one. Only those in use: git opens more than it is
 * given. `blame` is out: it reads the file `blame.ignoreRevsFile` names, links
 * followed, and prints a line of it.
 */
const GIT_READS: Record<string, Flags> = {
  status: {
    short: "bsz",
    text: "u",
    long: "branch ignored long porcelain short untracked-files",
  },
  log: LOG,
  show: LOG,
  diff: DIFF,
  // Not `show-superproject-working-tree`: it reads the repository above this one.
  "rev-parse": {
    long: "abbrev-ref absolute-git-dir git-common-dir git-dir is-inside-work-tree quiet short show-prefix show-toplevel symbolic-full-name verify",
  },
  "ls-files": {
    short: "cdmosuz",
    long: "cached deleted directory error-unmatch exclude-standard full-name modified others stage unmerged",
  },
};
const has = (names: string | undefined, name: string) => names?.split(" ").includes(name) ?? false;

/** Whether `arg` is nothing but flags its command is known by; a long one's value is judged as a path. */
function knownFlag(flags: Flags, arg: string, value: (path: string) => boolean): boolean {
  if (flags.prints) return value(arg);
  if (arg.startsWith("--")) {
    const [, name = "", , held] = /^--([a-z0-9-]+)(=(.*))?$/.exec(arg) ?? [];
    return has(flags.long, name) && (held === undefined || value(held));
  }
  if (flags.word) return has(flags.word, arg.slice(1));
  // `-20`, as `head` and `git log` take it.
  if (flags.number && /^-\d+$/.test(arg)) return true;
  for (let i = 1; i < arg.length; i++) {
    const letter = arg[i] as string;
    if (flags.text?.includes(letter)) return true;
    if (flags.number?.includes(letter)) return /^[-+]?\d*$/.test(arg.slice(i + 1));
    if (!flags.short?.includes(letter)) return false;
  }
  return true;
}

/** The words of a command without a separator it is given before any file: a space or a `/` is no path. */
function withoutSeparator({ separator, valued = "" }: Flags, args: string[]): string[] {
  if (!separator) return args;
  const left: string[] = [];
  let at = 0;
  // Past the first file some programs take no flag: a word there is a name.
  for (; args[at]?.startsWith("-"); at++) {
    const arg = args[at] as string;
    if (arg.length === 3 && arg[1] === separator) continue;
    // The next word is its value, whatever it looks like.
    const takes = arg.startsWith("--")
      ? !arg.includes("=")
      : arg.length > 2 && `${separator}${valued}`.includes(arg.at(-1) as string);
    if (takes) break;
    if (arg === `-${separator}` && args[at + 1]?.length === 1) at++;
    else {
      left.push(arg);
      if (arg.length === 2 && valued.includes(arg[1] as string) && at + 1 < args.length)
        left.push(args[++at] as string);
    }
  }
  return [...left, ...args.slice(at)];
}

/** Past this a command is asked about: each word is a path to resolve, and the CLI does not wait for ever. */
const MAX_COMMAND = 16_384;

/** Control characters, those not seen, and any space but the plain one, taken out before. */
const ODD = /[\p{Cc}\p{Cf}\p{Z}]/u;
/** Anything that chains, substitutes, redirects or expands: such a command is never read-only here. */
const SHELL = /[;&|`$<>(){}\\~\n\r*?[\]!#]/;

/** Joined as a canonical path is, which on Windows has no `\\`. */
const join = (...names: string[]) => (windows ? names.join("/") : joined(...names));

const PLAIN: GuardDecision = {
  decision: "allow",
  reason: "devpit Agents: it only reads, in folders this computer allows the agent.",
};
const SECRET: GuardDecision = {
  decision: "ask",
  rule: "secret",
  reason: "devpit Agents: it may show a file that holds a secret, so the agent's level asks.",
};

const outside = (what: string): GuardDecision => ({
  decision: "ask",
  rule: "outside_folder",
  reason: `devpit Agents: ${what} reaches outside the session's folder, so the agent's level asks.`,
});

/**
 * Whether `path` (relative to `cwd`) resolves inside `folder`, or one of them, links followed.
 * A `..` after a link is another place to a program, which follows the link
 * first, than to one that tidies the path before: both have to be inside. Nor
 * is it one the CLI may open under another name: it trims what it is given.
 */
export function inside(
  path: string,
  cwd: string,
  folder: string | readonly string[],
  budget?: Budget,
): boolean {
  if (path.startsWith("~") || path !== path.trim() || path !== path.normalize("NFC")) return false;
  if (ODD.test(path.replaceAll(" ", ""))) return false;
  const full = from(cwd, path);
  return [...new Set([full, normalize(full)])].every((way) => {
    const real = tryCanonical(way, budget);
    return real !== undefined && [folder].flat().some((root) => within(real, root));
  });
}

const kindOf = (path: string) => {
  const found = lstatSync(path, { throwIfNoEntry: false });
  return found?.isDirectory() ? "folder" : found?.isFile() ? "file" : found ? "other" : undefined;
};

/** What a short file of git's says, with no line break at its end; a link or anything else says nothing. */
const told = (path: string) =>
  kindOf(path) === "file" && lstatSync(path).size < 4096
    ? readFileSync(path, "utf8").replace(/\r?\n$/, "")
    : "";

/** Whether a folder holds a repository's own files, as git tells one. */
const isRepository = (git: string) =>
  /^(?:ref: refs\/.+|[0-9a-f]{40,64})$/.test(told(join(git, "HEAD"))) &&
  ["objects", "refs"].every((name) => kindOf(join(git, name)) === "folder") &&
  kindOf(join(git, "commondir")) === undefined;

/** Where a path in one of git's files leads: nowhere when a `..` after a link makes it two places. */
function leads(base: string, path: string): string | undefined {
  const full = from(base, path);
  const real = tryCanonical(full);
  return real === tryCanonical(normalize(full)) ? real : undefined;
}

/** Where the config of a submodule's repository says its files are, when it says so once and plainly. */
function filesOf(git: string): string | undefined {
  const said = [...told(join(git, "config")).matchAll(/^\s*worktree\s*=\s*(.*?)\s*$/gim)];
  const path = said.length === 1 ? said[0]?.[1] : undefined;
  return path && !/["\\;#]/.test(path) ? leads(git, path) : undefined;
}

/**
 * The top of the repository git would find from `cwd`, when it is one a `.git`
 * makes inside `folder`, or a worktree or a submodule there. In one that starts above it, git shows files
 * of the rest; and git takes any folder that looks like one for a repository,
 * with the programs its `config` names, which a clone can bring. A `.git` that
 * git would pass over, or that leads to another repository, is none.
 */
function repositoryInside(cwd: string, folder: string): string | undefined {
  try {
    let at = tryCanonical(cwd);
    for (; at !== undefined && within(at, folder); at = dirname(at)) {
      const git = join(at, ".git");
      const kind = kindOf(git);
      if (kind === "folder") return isRepository(git) ? at : undefined;
      if (kind) {
        // A worktree's is in its repository's `worktrees`, and names the `.git` it is of.
        const led = /^gitdir: (.+)$/.exec(told(git))?.[1];
        const own = led && leads(at, led);
        // A submodule's is in the repository it is of, and its config names this folder.
        if (own && isRepository(own)) return filesOf(own) === at ? at : undefined;
        const common = own && /^(.+)\/worktrees\/[^/]+$/.exec(own)?.[1];
        const says = (name: string) =>
          own && told(join(own, name)) && leads(own, told(join(own, name)));
        return common !== undefined && says("commondir") === common && says("gitdir") === git
          ? at
          : undefined;
      }
      if (kindOf(join(at, "HEAD")) || at === dirname(at)) return undefined;
    }
  } catch {
    // Not to be read: git may still read it.
  }
  return undefined;
}

/** The folder part of a glob pattern: its segments before the first one with a wildcard. */
function globBase(pattern: string): string {
  const segments = namesIn(pattern);
  const fixed = segments.findIndex((s) => /[*?[{]/.test(s));
  const base = (fixed < 0 ? segments : segments.slice(0, fixed)).join("/");
  return base || (pattern.startsWith("/") ? "/" : ".");
}

/**
 * On Windows a drive may be named where a wildcard hides it (`{C:,x}/`), and a
 * `\\` before a brace is a separator to some and takes its meaning away for others.
 */
const leavesDrive = (pattern: string) =>
  /^[\\/]|\\[[\]{}!,\\]|[{,]\s*\\|\.\.\\/.test(pattern) ||
  pattern.replace(/^[A-Za-z]:(?=[\\/])/, "").includes(":");

/**
 * Whether a glob pattern may lead out of its base: a way up anywhere, or braces
 * and brackets that could spell one (`.{.,x}`) or a path from the root.
 */
const leavesBase = (pattern: string) =>
  namesIn(pattern).includes("..") ||
  (windows && leavesDrive(pattern)) ||
  (/[{[]/.test(pattern) &&
    /[/{,]\.\.(?:$|[/},])|[{,]\s*[/~]|(?:^|[/{,[])\.[.{}[\],]|[{,][,}]/.test(pattern));

/**
 * The words of a plain command line, as the shell joins them: quoted and bare
 * pieces with no space between are one word (`'-'exec` is `-exec`). Anything
 * shell-like is refused, and so is a line break or any other control
 * character: a second line is a second command. A space of another kind, or a
 * character that is not seen, belongs to a name in some shells: refused too.
 */
export function words(line: string): string[] | undefined {
  const command = line.replace(/^[ \t\n]+/, "").replace(/(?<![ \t\n])[ \t\n]+$/, "");
  if (ODD.test(command.replace(/[ \t]/g, ""))) return undefined;
  // zsh may be set to read `''` inside quotes as one quote.
  if (/[^ \t]''|''[^ \t]/.test(command)) return undefined;
  const out: string[] = [];
  const piece = /([ \t]+)|'([^']*)'|"([^"]*)"|([^ \t'"]+)/y;
  let word: string | undefined;
  let quoted = false;
  for (let at = 0; at < command.length; at = piece.lastIndex) {
    piece.lastIndex = at;
    const m = piece.exec(command);
    // An unclosed quote.
    if (!m) return undefined;
    if (m[1] !== undefined) {
      if (word !== undefined) out.push(word);
      word = undefined;
      quoted = false;
      continue;
    }
    // So may a quote that opens right where another closed: `'a '' b'`.
    if (quoted && m[2] !== undefined) return undefined;
    quoted = m[2] !== undefined;
    if (m[3] !== undefined && /[$`\\]/.test(m[3])) return undefined;
    if (m[4] !== undefined && SHELL.test(m[4])) return undefined;
    // zsh: `=name` is the path of that program, also after a `=` or a `:` when it
    // is set to, and `^` another wildcard.
    if (
      m[4] !== undefined &&
      (/(?:^|[=:])=/.test(`${word?.at(-1) ?? ""}${m[4]}`) || /\^/.test(m[4]))
    )
      return undefined;
    word = (word ?? "") + (m[2] ?? m[3] ?? m[4] ?? "");
  }
  if (word !== undefined) out.push(word);
  return out.length ? out : undefined;
}

/** Where `git -C <folder>` runs, and what follows it; nowhere when that is not plain. */
function gitIn(args: string[], cwd: string): { at: string | undefined; args: string[] } {
  if (args[0] !== "-C") return { at: cwd, args };
  return { at: args[1] ? leads(cwd, args[1]) : undefined, args: args.slice(2) };
}

/** The repository a plain git command reads, when it is whole in one of the folders. */
export function repositoryOf(
  command: string,
  cwd: string,
  folder: string | readonly string[],
): { top: string; elsewhere: boolean } | undefined {
  const [name, ...all] = words(command) ?? [];
  if (name !== "git") return undefined;
  // Git is a program of Windows: Git Bash turns `/c/a` into `C:/a` for it, but not with a `[` in it.
  if (windows && all.some((arg) => /(?:^|=)\//.test(arg))) return undefined;
  const elsewhere = all[0] === "-C";
  // Without it, only in the session's own folder, where the CLI judges it too.
  if (!elsewhere && typeof folder !== "string") return undefined;
  const { at } = gitIn(all, cwd);
  for (const root of at === undefined ? [] : [folder].flat()) {
    const top = repositoryInside(at as string, root);
    if (top) return { top, elsewhere };
  }
  return undefined;
}

/**
 * Whether a command only reads inside the folder, as far as a plain reading can
 * tell. What it does not know, a command or a flag, is never a plain read.
 */
export function readsInside(
  command: string,
  cwd: string,
  folder: string | readonly string[],
): boolean {
  if (command.length > MAX_COMMAND || !inside(".", cwd, folder)) return false;
  const [name = "", ...all] = words(command) ?? [];
  const { at, args } = name === "git" ? gitIn(all, cwd) : { at: cwd, args: all };
  if (at === undefined || (at !== cwd && !inside(all[1] ?? "", cwd, folder))) return false;
  let flags = Object.hasOwn(READ_ONLY, name) ? READ_ONLY[name] : undefined;
  let reach = folder;
  if (name === "git") {
    const read = args.shift() ?? "";
    flags = Object.hasOwn(GIT_READS, read) ? GIT_READS[read] : undefined;
    // `%G?` and its like run the program that checks a signature.
    if (args.some((arg) => /%[-+ ]*G/.test(arg))) return false;
    const repository = repositoryOf(command, cwd, folder);
    if (!repository) return false;
    // Of what lies beside it, `git diff` shows all there is, in no repository at all.
    reach = repository.top;
  }
  if (!flags) return false;
  if (flags.texts) return true;
  // One word that is no flag, and nothing past it: a flag there may be the file it writes to.
  if (flags.oneFile && args.slice(0, -1).some((arg) => !/^-./.test(arg))) return false;
  const known = flags;
  const budget = newBudget();
  const named = (path: string) => inside(path, at, reach, budget);
  return [...new Set(withoutSeparator(known, args))].every((arg) => {
    // It ends the flags only where no flag takes it as a value, and `find` reads on after it:
    // so a word that begins with a dash is judged as a flag past it too.
    if (arg === "--") return name === "git";
    // It is a name as well: some programs take no flag after the first name (macOS's do not).
    const flag = arg.startsWith("-") && arg !== "-";
    return (!flag || knownFlag(known, arg, named)) && named(arg);
  });
}

/** Whether a path names a file of a secret's name, itself or where its links lead. */
export const isSecret = (path: string, cwd: string) =>
  secretName(path) || secretName(tryCanonical(from(cwd, path)) ?? path);

/**
 * Whether a search through all of these may show a secret. In the session's
 * own folder it is let through as it always was: most projects have an `.env`
 * at their top, and every search in them would ask.
 */
function deepSecret(paths: string[], cwd: string, folder: string, scan?: Scan): boolean {
  const through = new Set<string>();
  for (const path of new Set(paths)) {
    const real = tryCanonical(from(cwd, path));
    if (real === undefined) return true;
    if (within(real, folder) || kindOf(real) !== "folder") continue;
    if (secretName(real)) return true;
    through.add(real);
  }
  return secretWithin([...through], scan);
}

/** Whether a plain command that only reads would show what is in a file of a secret's name. */
export function showsSecret(command: string, ran: string, folder: string, scan?: Scan): boolean {
  const [name = "", ...all] = words(command) ?? [];
  if (NAMES_ONLY.has(name)) return false;
  const { at: cwd, args } = name === "git" ? gitIn(all, ran) : { at: ran, args: all };
  if (cwd === undefined || (args !== all && isSecret(cwd, ran))) return true;
  try {
    // What it looks for by name, wherever it is: git's paths and `<commit>:<path>`, and `--include`.
    const past = args.indexOf("--");
    const named = args.flatMap((arg, i) => {
      if (name !== "git") {
        if (arg === "--include") return args[i + 1] ?? [];
        return arg.startsWith("--include=") ? arg.slice("--include=".length) : [];
      }
      if (arg.includes(":")) return arg.slice(arg.indexOf(":") + 1);
      return past >= 0 && i > past ? arg : [];
    });
    if (named.some(secretGlob)) return true;
    // The words to search for may look like such a name too: only a file that is there counts.
    if ([...new Set(args)].some((a) => kindOf(from(cwd, a)) !== undefined && isSecret(a, cwd)))
      return true;
    if (name !== "grep") return false;
    // With no file named it searches where it runs. Some greps look in a folder with no flag for it.
    const all = args.some((arg) => /^(?:-[^-]*r|--recursive)/.test(arg));
    return deepSecret(all ? [".", ...args] : args, cwd, folder, scan);
  } catch {
    return true;
  }
}

/** A command of a line, and the folders it may run in. */
export type Placed = { command: string; places: string[] };
/** Folders one command of a line may run in, before it is asked about. */
const MAX_PLACES = 4;

const CD_PLAIN = windows ? /^(?:\/|\.(?:\/|$)|[A-Za-z]:[\\/])/ : /^(?:\/|\.(?:\/|$))/;

/** The folder a `cd` of a line leads to from `cwd`, when that does not depend on the shell's settings. */
function moved(
  args: string[],
  cwd: string,
  folder: string | readonly string[],
): string | undefined {
  const [path = "", ...more] = args;
  // Any other name may be looked up in `CDPATH`, and `..` goes back the way the shell came.
  if (more.length || !CD_PLAIN.test(path) || namesIn(path).includes("..")) return undefined;
  const real = inside(path, cwd, folder) ? tryCanonical(from(cwd, path)) : undefined;
  return real !== undefined && kindOf(real) === "folder" ? real : undefined;
}

/**
 * The commands of a line, each with where it may run, its `cd`s taken out;
 * nothing when any of it is not read with certainty. A `cd` is read only where
 * what follows runs if it worked; past that, the folder may be either.
 */
export function commandsOf(
  line: string,
  cwd: string,
  folder: string | readonly string[],
): Placed[] | undefined {
  if (line.length > MAX_COMMAND) return undefined;
  if (words(line)) return [{ command: line, places: [cwd] }];
  const parts = partsOf(line);
  if (!parts) return undefined;
  const out: Placed[] = [];
  // Where the next runs if all before it worked, and where else it may.
  let here = [cwd];
  let all = [cwd];
  for (const [i, { text, by }] of parts.entries()) {
    if (by === ";" || by === "||") here = all;
    const [name, ...args] = words(text) ?? [];
    if (name === undefined) return undefined;
    if (name !== "cd") {
      out.push({ command: text, places: here });
      continue;
    }
    if (by === "|" || by === "||" || parts[i + 1]?.by !== "&&") return undefined;
    const led = here.map((place) => moved(args, place, folder));
    if (led.some((place) => place === undefined)) return undefined;
    here = [...new Set(led as string[])];
    all = [...new Set([...all, ...here])];
    if (all.length > MAX_PLACES) return undefined;
  }
  return out.length ? out : undefined;
}

/** `/c/a` is `C:/a` to Git Bash, and may be `C:/c/a` to a tool that is given it. */
const rootless = (path: string) => windows && /^[\\/]/.test(path);

/** What a command is judged by, besides its words. */
type Where = Pick<GuardInput, "folder" | "mayRun"> & { folders: readonly string[] };

const ASKED: GuardDecision = {
  decision: "ask",
  rule: "command",
  reason: "devpit Agents: the agent's level asks before this command.",
};

/** The guard's word on one plain command. */
function guardCommand(
  command: string,
  cwd: string,
  { folder, folders, mayRun = mayRunPrograms }: Where,
  scan: Scan,
): GuardDecision | undefined {
  const here = readsInside(command, cwd, folder);
  // Git runs what its repository names, which the command does not say.
  const there = here || readsInside(command, cwd, folders);
  const repository = there ? repositoryOf(command, cwd, here ? folder : folders) : undefined;
  if (repository && mayRun(repository.top))
    return {
      decision: "ask",
      rule: "command",
      reason:
        "devpit Agents: git may run a program that this repository's settings name, so the agent's level asks.",
    };
  if (!there) return ASKED;
  if (showsSecret(command, cwd, folder, scan)) return SECRET;
  // The CLI asks about any `git -C`, for what was looked at above.
  return here && !repository?.elsewhere ? undefined : PLAIN;
}

/**
 * What judges the commands of one line: one repository is looked into, once, and
 * folders no further than for a single command. The CLI goes on without a late answer.
 */
export function judgeOf(
  where: Where,
  scan = newScan(),
): (placed: Placed) => GuardDecision | undefined {
  const { mayRun = mayRunPrograms } = where;
  let seen: { top: string; runs: boolean } | undefined;
  const once = (top: string) => {
    seen ??= { top, runs: mayRun(top) };
    return seen.top !== top || seen.runs;
  };
  return ({ command, places }) => {
    let said: GuardDecision | undefined;
    for (const place of places) {
      const now = guardCommand(command, place, { ...where, mayRun: once }, scan);
      if (now && now.decision !== "allow") return now;
      said ??= now;
    }
    return said;
  };
}

/**
 * The guard's word on a command line. One that joins several is not asked
 * about only when none of them would be alone, and then the node says so: the
 * CLI asks about some of those lines by itself. Its own rules still hold.
 */
function guardLine(line: string, cwd: string, where: Where): GuardDecision | undefined {
  const commands = commandsOf(line, cwd, where.folders);
  if (!commands) return ASKED;
  const judge = judgeOf(where);
  for (const placed of commands) {
    const said = judge(placed);
    if (said && said.decision !== "allow") return said;
    if (placed.command === line) return said;
  }
  return PLAIN;
}

const no = (rule: GuardRule, reason: string): GuardDecision => ({
  decision: "deny",
  rule,
  reason: `devpit Agents: ${reason}`,
});

/** Why a person is not even asked about a folder, if they are not: a yes would not open it. */
function neverOpens(path: unknown, { home, listed, automatic, scope }: Openable) {
  if (typeof path !== "string" || !isAbsolute(path) || ODD.test(path.replaceAll(" ", "")))
    return "give plain, absolute paths";
  const real = tryCanonical(path);
  if (real !== path) return `give the real path${real ? `, ${real}` : ""}: ${path}`;
  if (kindOf(real) !== "folder") return `it is no folder: ${path}`;
  if (scope && !scope.some((root) => within(real, root)))
    return `it is outside this agent's scope: ${path}`;
  if (secretName(join(real, "x"))) return `its name says that it holds secrets: ${path}`;
  if (listed.some((root) => within(real, root))) return undefined;
  const names = real === home || !within(real, home) ? ["."] : namesIn(real.slice(home.length));
  return !automatic || names.some((name) => name.startsWith("."))
    ? `this computer does not open it: ${path}`
    : undefined;
}

/** Whether the operator opened this folder already: listed on this computer, or named in the agent's scope. */
export const opened = (path: string, openable: Openable) =>
  !neverOpens(path, openable) &&
  (openable.scope !== undefined || openable.listed.some((root) => within(path, root)));

/** A session that only reads asks for other folders: those its operator opened already, and no other. */
function guardFolders({ toolInput, folder, openable }: GuardInput, open: string[]) {
  const asked = Array.isArray(toolInput.folders) ? toolInput.folders : [];
  if (!openable || !asked.length) return no("outside_folder", "no folder to ask about.");
  const why = asked.map((path) => neverOpens(path, openable)).find(Boolean);
  if (why) return no("outside_folder", `${why}. Ask again without it, and say so in your report.`);
  if (asked.every((path) => [folder, ...open].some((root) => within(path as string, root))))
    return undefined;
  const shut = asked.find(
    (path) =>
      ![folder, ...open].some((root) => within(path as string, root)) &&
      !opened(path as string, openable),
  );
  return shut === undefined
    ? undefined
    : no(
        "outside_folder",
        `the operator did not open it to this agent: ${shut}. Go on without it, and say in your report that the agent's scope lacks it.`,
      );
}

/** What a session that only reads is told in place of a question its person would not say yes to. */
function heldToReads(said: GuardDecision): GuardDecision {
  if (said.decision !== "ask") return said;
  if (said.rule === "secret")
    return no(
      "secret",
      "it may show a file whose name says that it holds a secret, which stays closed to this session. To search a folder, use grep in Bash, which passes over them. Say in your report what you did not read.",
    );
  if (said.rule === "outside_folder")
    return no(
      "outside_folder",
      "that folder is not open to this session, which does not mean that it is not there. Ask for it with the devpit `read_folders` tool, with any other you need, in one call.",
    );
  if (said.rule === "web")
    return no("web", "this session only reads this computer. Say in your report what you needed.");
  if (said.rule === "other_server")
    return no(
      "other_server",
      "the operator did not let this tool run unasked, and nobody is asked in a session that only reads. Name it in your report.",
    );
  return no(
    said.rule ?? "tool",
    "it may do more than read, and nobody is asked in a session that only reads. Say in your report what you would have done.",
  );
}

/**
 * Whether git is plainly asked for a file of a secret's name as some commit has it:
 * `HEAD:.env`, or past `--`. Only a help: what a commit holds is there to be read.
 */
const gitShowsSecret = (command: string) =>
  command.split(/[;|&\n]/).some((part) => {
    const asked = /(?:^|[\s(])git\s(.*)/.exec(part)?.[1]?.replace(/['"]/g, "") ?? "";
    const [before = "", ...past] = asked.split(/\s--(?=\s)/);
    return [
      ...before.split(/[\s()]+/).flatMap((word) => word.split(":").slice(1)),
      ...past.join(" ").split(/[\s()]+/),
    ].some((name) => secretGlob(name));
  });

/** Whether a read shows what the shell passes over: a login in git's settings, or a search of a whole folder. */
const showsMore = (tool: string, path: string) =>
  holdsLogin(path) ||
  holdsLogin(tryCanonical(path) ?? path) ||
  (tool === "Grep" && kindOf(tryCanonical(path) ?? path) === "folder");

/** Whether a subagent would work in a copy of the repository. */
const copies = ({ toolInput, folder }: GuardInput) =>
  toolInput.isolation !== undefined ||
  (typeof toolInput.subagent_type === "string" &&
    makesCopy(toolInput.subagent_type, folder, process.env.CLAUDE_CONFIG_DIR));

/**
 * Holds a session to its agent's level when the operator's own settings load:
 * their allow rules, or a repository's, would otherwise run unasked what the
 * level asks about. Returns the decision for Claude Code's PreToolUse hook, or
 * nothing when the CLI's own handling at that level already holds. A session that
 * only reads asks nothing: what it may not do is refused, with why.
 */
export function guard(input: GuardInput): GuardDecision | undefined {
  const { tool, toolInput, onlyReads, sealed } = input;
  if (!onlyReads) return guardAt(input);
  if (tool === READ_FOLDERS) return guardFolders(input, [...(input.folders ?? [])]);
  if (EDITS.has(tool)) return no("edit", "this session only reads.");
  if ((tool === "Agent" || tool === "Task") && copies(input))
    return no("tool", "this session only reads, so it makes no copy to work in.");
  if (tool === "Bash" && sealed && typeof toolInput.command === "string") {
    if (gitShowsSecret(toolInput.command)) return heldToReads(SECRET);
    return {
      decision: "allow",
      reason: "devpit Agents: the system closes it in: it only reads.",
      command: sealed(toolInput.command),
    };
  }
  if (tool === "Bash")
    return no(
      "command",
      "this computer cannot close a command in, so this session runs none. Use Read, Grep and Glob.",
    );
  const said = guardAt(input);
  return said && heldToReads(said);
}

function guardAt(input: GuardInput): GuardDecision | undefined {
  const { level, folder, tool, toolInput, cwd } = input;
  if (DENIED_TOOLS.includes(tool))
    return {
      decision: "deny",
      rule: "tool",
      reason: `devpit Agents: ${tool} is off on this computer. Use Bash.`,
    };
  if (!GUARDED.includes(level)) return undefined;
  const others = level === "read-only" && !input.onlyReads ? [] : (input.folders ?? []);
  const folders = [folder, ...others, ...(input.temp ? [input.temp] : [])];
  const text = (key: string) =>
    typeof toolInput[key] === "string" ? (toolInput[key] as string) : undefined;
  const own = [DEVPIT_MCP_NAME, ...(input.connections ?? [])];
  // After the server's name, a `_` or another `__` may belong to a name that begins like it:
  // `mcp__devpit__x__read` to `devpit__x`, and `mcp__devpit___read` to `devpit_` or `devpit.`.
  const rest = own
    .filter((name) => tool.startsWith(`mcp__${name}__`))
    .map((name) => tool.slice(`mcp__${name}__`.length));
  if (rest.some((name) => !name.startsWith("_") && !name.includes("__"))) return undefined;
  if (tool.startsWith("mcp__") && mayReadUnasked(tool, input.mcpReads))
    return {
      decision: "allow",
      reason: "devpit Agents: the operator lets this tool run unasked on this computer.",
    };
  if (tool.startsWith("mcp__"))
    return {
      decision: "ask",
      rule: "other_server",
      reason: `devpit Agents: ${tool} is another MCP server's tool, so the agent's level asks.`,
    };
  if (WEB.has(tool))
    return {
      decision: "ask",
      rule: "web",
      reason: `devpit Agents: ${tool} goes to the web, so the agent's level asks.`,
    };
  if (READS.has(tool)) {
    const paths = [text("file_path"), text("notebook_path"), text("path")].filter(
      (p): p is string => p !== undefined,
    );
    const pattern = text("pattern");
    if (tool === "Glob" && pattern !== undefined) {
      // Judged before a folder goes in front of it: the CLI may expand or trim it.
      if (leavesBase(pattern) || pattern.startsWith("~") || pattern !== pattern.trim())
        return outside(tool);
      const base = globBase(pattern);
      const under = text("path");
      // As it is written too: whichever folder the CLI takes it from, it stays inside.
      paths.push(base, ...(under === undefined || isAbsolute(base) ? [] : [`${under}/${base}`]));
    }
    if (!paths.length) paths.push(".");
    if (paths.some(rootless)) return outside(tool);
    if (!paths.every((p) => inside(p, cwd, folders))) return outside(tool);
    const here = paths.every((p) => inside(p, cwd, folder));
    const names = tool === "Glob" || tool === "LS";
    if (!names && paths.some((p) => isSecret(p, cwd))) return SECRET;
    // Held to what a command of its shell reads.
    if (input.onlyReads && !names && paths.some((p) => showsMore(tool, from(cwd, p))))
      return SECRET;
    if (tool === "Grep" && (secretGlob(text("glob") ?? "") || deepSecret(paths, cwd, folder)))
      return SECRET;
    return here ? undefined : PLAIN;
  }
  if (EDITS.has(tool)) {
    if (level === "read-only")
      return {
        decision: "deny",
        rule: "edit",
        reason: "devpit Agents: this agent's level is read-only.",
      };
    if (level === "ask")
      return {
        decision: "ask",
        rule: "edit",
        reason: `devpit Agents: the agent's level asks before ${tool}.`,
      };
    const path = text("file_path") ?? text("notebook_path");
    return path !== undefined && !rootless(path) && inside(path, cwd, folder)
      ? undefined
      : outside(tool);
  }
  if (tool === "Bash") {
    return guardLine(text("command") ?? "", cwd, { folder, folders, mayRun: input.mayRun });
  }
  if (QUIET.has(tool)) return undefined;
  // Any other tool may run a command (Monitor does, under the Bash allow rules;
  // a skill may too) or reach outside: a tool the node does not know is asked.
  return {
    decision: "ask",
    rule: "tool",
    reason: `devpit Agents: ${summary(tool)} is a tool the agent's level asks before.`,
  };
}

/** A tool's name for a reason line: short, with no control character. */
export const summary = (tool: string) => tool.replace(/[^\w.:-]/g, "").slice(0, 64) || "this";

export type Seal = { shell: string; nonce: string };

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** What stands between the guard's own words and the command. */
export const SEAL_END = "exit 126; }\n";

/**
 * A command that runs closed in or not at all: in any shell but the session's
 * own, which alone knows its word, it goes to that one first.
 */
export const sealedCommand =
  ({ shell, nonce }: Seal) =>
  (command: string) =>
    `[ "$DEVPIT_SEALED" = ${nonce} ] || { exec ${quoted(shell)} -c ${quoted(command)}; ${SEAL_END}${command}`;

const sealIn = (kept: unknown): Seal | undefined => {
  const { shell, nonce } = (kept ?? {}) as Record<string, unknown>;
  return typeof shell === "string" && typeof nonce === "string" && /^[a-z0-9]{16,64}$/.test(nonce)
    ? { shell, nonce }
    : undefined;
};

/** What the node keeps for a session's guard, in a file of its own. */
type Kept = {
  folders: string[];
  /** The shell that closes its commands in, tried as the session opened, and what that shell knows. */
  seal?: Seal | undefined;
  /** The level the session is at now, and the highest one this node allows. */
  level?: PermissionLevel | undefined;
  ceiling?: PermissionLevel | undefined;
  temp?: string | undefined;
  /** The file of the MCP tools a person let run unasked. */
  mcpReads?: string | undefined;
  openable?: Openable | undefined;
};

/** Nothing when it cannot be read: the guard then knows the session's folder and first level alone. */
function keptIn(path: string): Kept {
  try {
    const kept = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const folders = Array.isArray(kept.folders) ? kept.folders : [];
    return {
      folders: folders.filter(
        (f): f is string => typeof f === "string" && isAbsolute(f) && f !== "/",
      ),
      level: asLevel(kept.level),
      ceiling: asLevel(kept.ceiling),
      seal: sealIn(kept.seal),
      ...(typeof kept.temp === "string" && isAbsolute(kept.temp) ? { temp: kept.temp } : {}),
      ...(typeof kept.mcpReads === "string" ? { mcpReads: kept.mcpReads } : {}),
      // The node's own file, as the rest of it.
      ...(kept.openable ? { openable: kept.openable as Openable } : {}),
    };
  } catch {
    return { folders: [] };
  }
}

/**
 * The level a call is judged at. The operator may switch the CLI's mode while
 * the session runs, and each call says the mode it runs in. A subagent's call
 * says its own, which a repository's file may name: it counts for nothing.
 */
function levelOf(
  started: PermissionLevel,
  kept: Kept,
  body: { permission_mode?: unknown; agent_id?: unknown },
): PermissionLevel {
  const { ceiling } = kept;
  if (!ceiling || started === "read-only") return started;
  const level = kept.level && kept.level !== "read-only" ? kept.level : started;
  const now = above(level, ceiling) ? ceiling : level;
  if (body.agent_id !== undefined) return now;
  return switched(now, body.permission_mode, ceiling) ?? now;
}

/**
 * The PreToolUse hook's answer: on input it cannot read, it asks. After the
 * level and the folder, `rest` is `--folders=<file>` (a session of a node from
 * before it has none), `--only-reads` for a session that only reads, `--brought=`
 * with the MCP servers somebody else named for it, and its connections' names.
 */
export function guardHook(
  level: string,
  folder: string,
  stdin: string,
  rest: string[] = [],
): { hookSpecificOutput: Record<string, unknown> } | undefined {
  return guardCall(level, folder, stdin, rest)?.answer;
}

/** What the guard held back, for the node's log: never what the call was given. */
export type Barred = { tool: string; decision: "ask" | "deny"; rule: string };

/** `guardHook`'s answer, with what the node is told of one it asks about or denies. */
export function guardCall(
  level: string,
  folder: string,
  stdin: string,
  rest: string[] = [],
): { answer: { hookSpecificOutput: Record<string, unknown> }; barred?: Barred } | undefined {
  let tool = "";
  let input: Record<string, unknown> = {};
  let decided: GuardDecision | undefined;
  const file = /^--folders=(.+)$/s.exec(rest[0] ?? "")?.[1];
  const flags = rest.slice(1).filter((arg) => arg.startsWith("--"));
  const onlyReads = flags.includes("--only-reads");
  const brought = /^--brought=(.*)$/s.exec(
    flags.find((f) => f.startsWith("--brought=")) ?? "",
  )?.[1];
  const connections =
    file === undefined ? rest : rest.slice(1).filter((arg) => !arg.startsWith("--"));
  try {
    const body = JSON.parse(stdin) as {
      tool_name?: unknown;
      tool_input?: unknown;
      cwd?: unknown;
      permission_mode?: unknown;
      agent_id?: unknown;
    };
    const known = GUARDED.find((l) => l === level);
    const root = isAbsolute(folder) ? tryCanonical(folder) : undefined;
    if (!known || !root || typeof body.tool_name !== "string") throw new Error("unreadable");
    tool = body.tool_name;
    const kept: Kept = file === undefined ? { folders: [] } : keptIn(file);
    if (body.tool_input && typeof body.tool_input === "object")
      input = body.tool_input as Record<string, unknown>;
    // What the CLI starts its shells with, as it has it now.
    const seal = kept.seal?.shell === process.env.CLAUDE_CODE_SHELL ? kept.seal : undefined;
    decided = guard({
      // The mode its CLI is switched to opens nothing in one that only reads.
      level: onlyReads ? known : levelOf(known, kept, body),
      folder: root,
      folders: kept.folders,
      tool: body.tool_name,
      toolInput: input,
      cwd: typeof body.cwd === "string" && isAbsolute(body.cwd) ? body.cwd : root,
      connections,
      temp: kept.temp,
      mcpReads:
        kept.mcpReads && body.tool_name.startsWith("mcp__")
          ? unaskedTools(kept.mcpReads).filter(
              (one) =>
                one === tool &&
                !isBrought(one, [...(brought?.split(",") ?? []), ...serversOf(root)]),
            )
          : undefined,
      onlyReads,
      openable: kept.openable,
      sealed: onlyReads && seal ? sealedCommand(seal) : undefined,
    });
  } catch {
    decided = onlyReads
      ? no("tool", "this call could not be read, so it does not run.")
      : { decision: "ask", reason: "devpit Agents could not read this call, so it asks." };
  }
  if (!decided) return undefined;
  const { decision, reason, rule = "unreadable", command } = decided;
  return {
    answer: {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        permissionDecisionReason: reason,
        ...(command === undefined ? {} : { updatedInput: { ...input, command } }),
      },
    },
    ...(decision === "allow" ? {} : { barred: { tool: summary(tool), decision, rule } }),
  };
}
