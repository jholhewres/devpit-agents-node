import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../canonical.ts";
import { gitAway, orphaned } from "../git-places.ts";
import { windows } from "../windows/path.ts";
import { programPath } from "../windows/programs.ts";

/**
 * Settings a repository may carry that name no program `git status`, `log`,
 * `show`, `diff`, `ls-files` or `rev-parse` runs, nor lead them elsewhere. One
 * not here, of a newer git or of another tool, counts as one that does.
 */
const INERT_SECTIONS = new Set(
  "advice am apply author branch checkout clean clone color column commit committer credential difftool fetch format gc gitflow github gui http https index init interactive maintenance mergetool notes pack pull push rebase receive remote rerere sendemail sequence stash status submodule svn-remote tag transfer url user versionsort worktree".split(
    " ",
  ),
);
const INERT: Record<string, string> = {
  core: "abbrev askpass autocrlf bare bigfilethreshold checkstat commentchar commitgraph compression editor eol excludesfile filemode filesreflocktimeout fsync fsyncmethod fsyncobjectfiles hidedotfiles hookspath ignorecase ignorestat logallrefupdates longpaths loosecompression multipackindex notesref packedrefstimeout precomposeunicode preloadindex protecthfs protectntfs quotepath repositoryformatversion safecrlf sharedrepository sparsecheckout sparsecheckoutcone splitindex sshcommand symlinks trustctime untrackedcache usereplacerefs warnambiguousrefs whitespace",
  diff: "algorithm colormoved colormovedws context dirstat ignoresubmodules indentheuristic interhunkcontext mnemonicprefix noprefix renamelimit renames statgraphwidth suppressblankempty tool wordregex wserrorhighlight",
  "diff.*": "algorithm binary cachetextconv funcname wordregex xfuncname",
  extensions: "noop objectformat refstorage relativeworktrees worktreeconfig",
  "filter.*": "required",
  gpg: "format",
  "gpg.*": "allowedsignersfile revocationfile",
  include: "path",
  "includeif.*": "path",
  lfs: "allowincompletepush batch concurrenttransfers fetchexclude fetchinclude fetchrecentalways fetchrecentcommitsdays fetchrecentrefsdays fetchrecentremoterefs lockignoredfiles locksverify pushurl repositoryformatversion setlockablereadonly skipdownloaderrors url",
  "lfs.*": "access locksverify",
  log: "abbrevcommit date decorate excludedecoration follow graphcolors initialdecorationset mailmap showroot",
  merge:
    "autostash branchdesc conflictstyle defaulttoupstream directoryrenames ff guitool log renamelimit renames renormalize stat suppressdest tool verbosity verifysignatures",
  "merge.*": "name recursive",
};
/** What Git LFS writes for itself, with `git lfs install --local`. */
const LFS: Record<string, RegExp> = {
  "filter.lfs.clean": /^git-lfs clean -- %f$/,
  "filter.lfs.smudge": /^git-lfs smudge (?:--skip )?-- %f$/,
  "filter.lfs.process": /^git-lfs filter-process(?: --skip)?$/,
};
/** A remote whose objects are fetched when they are missed, over a command the repository may name. */
const FETCHES = /^remote\..*\.(?:promisor|partialclonefilter)$/s;
const OFF = /^(?:false|no|off|0|)$/i;
const ON = /^(?:true|yes|on|1)$/i;

/** `value` is undefined for a key written alone, which is a yes. */
function inert(key: string, value: string | undefined): boolean {
  const [, section = "", sub, name = ""] = /^([^.]+)(?:\.(.*))?\.([^.]+)$/s.exec(key) ?? [];
  const yes = value === undefined || ON.test(value);
  const no = value !== undefined && OFF.test(value);
  // Git's own watcher, or none.
  if (key === "core.fsmonitor") return yes || no;
  // No pager without a terminal; one is named all the same.
  if (section === "pager") return yes || no;
  if (key === "log.showsignature") return no;
  // The others show what is in the submodule, by a git that runs there.
  if (key === "diff.submodule") return value === "short";
  if (section === "filter" && LFS[key]) return value !== undefined && LFS[key].test(value);
  if (FETCHES.test(key)) return false;
  if (INERT_SECTIONS.has(section)) return true;
  const known = INERT[sub === undefined ? section : `${section}.*`];
  return known?.split(" ").includes(name) ?? false;
}

/** Files of a repository's own looked at for one command: more than any has outside its objects. */
const MAX_FILES = 50_000;
/** No read shows what is in these: a hook is asked of apart, and the others are repositories or Git LFS's. */
const NOT_SHOWN = new Set(["hooks", "modules", "worktrees", "lfs"]);

/** Whether a repository's objects name another's to borrow from. */
const borrows = (objects: string) =>
  ["alternates", "http-alternates"].some((name) => {
    const found = lstatSync(join(objects, "info", name), { throwIfNoEntry: false });
    return found !== undefined && !(found.isFile() && found.size === 0);
  });

/**
 * Whether a repository's own files lead to another place, by a link or by the
 * objects it borrows: git shows words of what is there, or all of it.
 */
function leadsOut(git: string, budget: { files: number; end: number }, top = true): boolean {
  if (Date.now() > budget.end) return true;
  // Asked of by the name git uses, and known by which folder it is: a disk that
  // tells no `A` from `a` may list it as `Objects`.
  const at = join(git, "objects");
  if (top && borrows(at)) return true;
  const objects = top ? lstatSync(at, { throwIfNoEntry: false }) : undefined;
  return readdirSync(git, { withFileTypes: true }).some((entry) => {
    if (top && NOT_SHOWN.has(entry.name)) return false;
    if (--budget.files < 0 || entry.isSymbolicLink()) return true;
    if (!entry.isDirectory()) return false;
    const path = join(git, entry.name);
    const is = objects && lstatSync(path);
    if (!is || is.ino !== objects.ino || is.dev !== objects.dev)
      return leadsOut(path, budget, false);
    // There may be very many, so they are not counted; a link to one shows another repository's.
    return readdirSync(path, { withFileTypes: true }).some(
      (one) =>
        one.isSymbolicLink() ||
        Date.now() > budget.end ||
        (one.isDirectory() &&
          readdirSync(join(path, one.name), { withFileTypes: true }).some((each) =>
            each.isSymbolicLink(),
          )),
    );
  });
}

const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Repositories looked into for one command, submodules included, and for how long in all. */
const MAX_REPOSITORIES = 16;
const GIT_MS = 3000;
const MAX_OUTPUT = 32 * 1024 * 1024;
/** What asking git runs nothing of the repository's with. */
const QUIET = ["--no-pager", "-c", "core.fsmonitor=false"];

/**
 * Whether a plain read by git in the repository at `root` may run a program the
 * repository names: in its own config and what that includes, as a hook of the
 * index it refreshes, or in a submodule, which git looks into with a git of its
 * own; or may show what its own files lead to elsewhere. The operator's own config, theirs to write, is not looked at. True too
 * when it cannot be told.
 */
export function mayRunPrograms(root: string, end = Date.now() + GIT_MS): boolean {
  let left = MAX_REPOSITORIES;
  const budget = { files: MAX_FILES, end };
  const program = programPath("git");
  const git = (cwd: string, ...args: string[]): string => {
    const ms = end - Date.now();
    if (ms <= 0 || !program) throw new Error("git took too long, or is not here");
    const ran = Bun.spawnSync([program, ...QUIET, ...args], {
      cwd,
      windowsHide: true,
      stdin: "ignore",
      stderr: "ignore",
      timeout: ms,
      maxBuffer: MAX_OUTPUT,
    });
    if (!ran.success || ran.stdout.length >= MAX_OUTPUT) throw new Error("git did not tell");
    return ran.stdout.toString();
  };
  const runs = (at: string): boolean => {
    if (left-- <= 0) return true;
    // Before any git in it: git would open what it names.
    if (gitAway(at, false)) return true;
    const told = git(at, "config", "--show-scope", "-z", "--list").split("\0");
    for (let i = 0; i + 1 < told.length; i += 2) {
      if (/^(?:system|global|command)$/.test(told[i] ?? "")) continue;
      const entry = told[i + 1] ?? "";
      const cut = entry.indexOf("\n");
      const key = cut < 0 ? entry : entry.slice(0, cut);
      // Git writes there where a submodule's files are: that they are here is asked of it below.
      if (key === "core.worktree") continue;
      if (!inert(key, cut < 0 ? undefined : entry.slice(cut + 1))) return true;
    }
    const hook = ["--git-path", "hooks/post-index-change"];
    const [files = "", path = "", own = "", common = "", ...more] = git(
      at,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      ...hook,
      "--absolute-git-dir",
      "--git-common-dir",
    ).split("\n");
    if (more.join("") || canonical(files) !== canonical(at)) return true;
    // Git for Windows runs a hook by its name with `.exe` too.
    if ((windows ? [path, `${path}.exe`] : [path]).some((hook) => there(hook))) return true;
    if ([...new Set([own, common])].some((dir) => leadsOut(dir, budget))) return true;
    const subs = git(at, "ls-files", "--stage", "-z")
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "));
    // A name that is no UTF-8 is not the one read here.
    if (subs.some((entry) => entry.includes("\uFFFD"))) return true;
    return subs
      .map((entry) => join(at, entry.slice(entry.indexOf("\t") + 1)))
      .some((sub) => lstatSync(join(sub, ".git"), { throwIfNoEntry: false }) && runs(sub));
  };
  try {
    // An older one follows a link in place of `.gitattributes`, and tells words of what it leads to.
    const [, major = "0", minor = "0"] = /(\d+)\.(\d+)/.exec(git(root, "version")) ?? [];
    if (Number(major) * 1000 + Number(minor) < 2032) return true;
    return runs(root);
  } catch {
    return true;
  }
}

/** Not all a repository's config says is known, so its programs cannot be turned off. */
export class ConfigNotRead extends Error {
  readonly code = "folder_not_allowed";
  constructor(root: string) {
    super(
      `Git did not tell all the settings of the repository at ${root}, so the node cannot keep its programs from running: no session opens in it. Look at its .git/config, which may be broken or far too large.`,
    );
  }
}

/** The content filters of the repository at `root`, of its own and not Git LFS's. Throws when git does not tell them all; there are none where there is no repository. */
export function ownFilters(root: string, max = MAX_OUTPUT): string[] {
  const program = programPath("git");
  if (!program) return [];
  let ran: ReturnType<typeof Bun.spawnSync>;
  try {
    ran = Bun.spawnSync([program, ...QUIET, "config", "--show-scope", "-z", "--list"], {
      cwd: root,
      windowsHide: true,
      stdin: "ignore",
      stderr: "ignore",
      timeout: GIT_MS,
      maxBuffer: max,
    });
  } catch {
    // There is no git to run them.
    return [];
  }
  if (!ran.success && orphaned(root)) return [];
  if (!ran.success || !ran.stdout || ran.stdout.length >= max) throw new ConfigNotRead(root);
  const told = ran.stdout.toString().split("\0");
  const filters = new Set<string>();
  for (let i = 0; i + 1 < told.length; i += 2) {
    if (/^(?:system|global|command)$/.test(told[i] ?? "")) continue;
    const [key = "", ...value] = (told[i + 1] ?? "").split("\n");
    const name = /^filter\.(.*)\.(?:clean|smudge|process)$/s.exec(key)?.[1];
    if (name !== undefined && !inert(key, value.join("\n"))) filters.add(name);
  }
  return [...filters];
}

/**
 * What git is given in a session of a folder nobody trusts, after the settings
 * `env` has, so that a mere `git status` or `git log` of Claude Code's does not run
 * the programs the repository at `root` names most simply: its watcher, the one that
 * checks signatures, those of a bare repository planted in it and, when it may have
 * others, its content filters. Git LFS's own stay. No hook is turned off, as one may
 * keep a secret out of a commit: `git status` and `git diff` leave the index as it is
 * instead, so that they call none. `unseen`: not every folder in it was looked at,
 * so git looks in none that the repository does not keep.
 */
export function quietGit(
  root: string,
  env: Record<string, string | undefined>,
  unseen = false,
): Record<string, string> {
  const set: [string, string][] = [
    ["core.fsmonitor", "false"],
    ["log.showSignature", "false"],
    ["diff.autoRefreshIndex", "false"],
    ["safe.bareRepository", "explicit"],
  ];
  if (unseen) set.push(["status.showUntrackedFiles", "no"]);
  if (existsSync(join(root, ".git")) && mayRunPrograms(root)) {
    set.push(["diff.ignoreSubmodules", "all"]);
    for (const name of ownFilters(root)) {
      for (const part of ["clean", "smudge", "process"]) set.push([`filter.${name}.${part}`, ""]);
      // Git then refuses the file: one the filter encrypts is never kept as it is.
      set.push([`filter.${name}.required`, "true"]);
    }
  }
  const at = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  return Object.fromEntries([
    ["GIT_OPTIONAL_LOCKS", "0"],
    ["GIT_CONFIG_COUNT", String(at + set.length)],
    ...set.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${at + i}`, key],
      [`GIT_CONFIG_VALUE_${at + i}`, value],
    ]),
  ]);
}
