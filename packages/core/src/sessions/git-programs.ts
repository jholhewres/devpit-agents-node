import { lstatSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../canonical.ts";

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
  core: "abbrev askpass autocrlf attributesfile bare bigfilethreshold checkstat commentchar commitgraph compression editor eol excludesfile filemode filesreflocktimeout fsync fsyncmethod fsyncobjectfiles hidedotfiles hookspath ignorecase ignorestat logallrefupdates longpaths loosecompression multipackindex notesref packedrefstimeout precomposeunicode preloadindex protecthfs protectntfs quotepath repositoryformatversion safecrlf sharedrepository sparsecheckout sparsecheckoutcone splitindex sshcommand symlinks trustctime untrackedcache usereplacerefs warnambiguousrefs whitespace",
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
 * own. The operator's own config, theirs to write, is not looked at. True too
 * when it cannot be told.
 */
export function mayRunPrograms(root: string, end = Date.now() + GIT_MS): boolean {
  let left = MAX_REPOSITORIES;
  const git = (cwd: string, ...args: string[]): string => {
    const ms = end - Date.now();
    if (ms <= 0) throw new Error("git took too long");
    const ran = Bun.spawnSync(["git", ...QUIET, ...args], {
      cwd,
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
    const [files = "", path = "", ...more] = git(
      at,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      ...hook,
    ).split("\n");
    if (more.join("") || canonical(files) !== canonical(at)) return true;
    if (lstatSync(path, { throwIfNoEntry: false })) return true;
    return git(at, "ls-files", "--stage", "-z")
      .split("\0")
      .filter((entry) => entry.startsWith("160000 "))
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
