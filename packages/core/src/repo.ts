import { lstat, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  PROTOCOL_MAJOR,
  type RepoQuery,
  type RepoRemote,
  type RepoState,
  repoRemote,
  repoState,
} from "@devpit/protocol";
import { within } from "./allowlist.ts";
import { exec as defaultExec, type Exec, type ExecResult, limited } from "./exec.ts";
import { gitBash } from "./git-bash.ts";
import { gitAway, gitAwayInside } from "./git-places.ts";
import { type Logger, silentLogger } from "./logger.ts";
import { flatten } from "./mcp/data.ts";
import type { DevpitNode } from "./node.ts";
import { childEnv } from "./turns.ts";
import { windows } from "./windows/path.ts";
import { NO_HOOKS, onlyOurs, programOf } from "./windows/programs.ts";

/** What `repo.state` says of a folder the node may look at. */
export type Repository = Omit<RepoState, "v" | "type" | "id" | "re" | "queryId" | "refused">;

const COMMITS = 20;
const PULLS = 10;
const GIT_MS = 5000;
/** `gh` asks a service over the network. */
const GH_MS = 8000;
/** Folders read at once; one asked about again while it is read shares the answer. */
const AT_ONCE = 4;

/**
 * Settings of a repository that are programs to run, put aside: its sessions
 * and whoever wrote it may set them, and reading its state must run none.
 */
const INERT = [
  "--no-pager",
  "-c",
  "core.fsmonitor=false",
  "-c",
  NO_HOOKS,
  "-c",
  "log.showSignature=false",
  "-c",
  "i18n.logOutputEncoding=UTF-8",
  // A bare repository planted inside another folder is not taken for one.
  "-c",
  "safe.bareRepository=explicit",
];
/** A partial clone: to count changes git may fetch what is missing, with a command the repository names. */
const FETCHES = /^(?:extensions\.partialclone|remote\..*\.(?:promisor|partialclonefilter))$/i;
/** A content filter, which `git status` runs on files that changed. */
const FILTER = /^filter\.(.*)\.(?:clean|smudge|process|required)$/is;
/** What git opens in a repository's own folder to answer what is asked here. */
const OPENED = [
  "HEAD",
  "branches",
  "commondir",
  "config",
  "config.worktree",
  "index",
  "info",
  "objects",
  "packed-refs",
  "refs",
  "reftable",
  "remotes",
  "shallow",
];
/** All that git keeps in the folder of its objects: whatever else is put there, it is never listed. */
const OBJECTS = [
  ...Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0")),
  "info",
  "pack",
];

/** Programs run at once at most, however many folders are read. */
const PROGRAMS = 8;
/** Refusals logged about one folder at most this often. */
const LOG_MS = 60_000;
/** And about this many folders in that time. */
const LOG_FOLDERS = 256;

/** A repository all of which is allowed: its files, where git keeps it, and how that stood. */
type Place = { root: string; gitDir: string; stood: string[] };

const openedOf = (gitDir: string, common: string) => [
  ...new Set([gitDir, common].flatMap((dir) => OPENED.map((name) => join(dir, name)))),
];

/** One line of text the wire takes, whatever the repository wrote. */
const line = (text: string, max: number) => flatten(text).slice(0, max).toWellFormed().trim();

const moment = (seconds: string): string => {
  const at = new Date(Number(seconds) * 1000);
  const text = Number.isNaN(at.getTime()) ? "" : at.toISOString();
  return /^\d{4}-/.test(text) ? text : new Date(0).toISOString();
};

/**
 * Where a remote's address leads: its host and path, without what may be a
 * secret in it (user, password, query); none for a path on this computer or a
 * remote helper's command.
 */
export function remoteOf(address: string): RepoRemote | undefined {
  const short = /^(?:[^@/\s:]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(?![:/]{2})\/*([^\s:?#]+)$/.exec(
    address,
  );
  let [host, path] = [short?.[1], short?.[2]];
  if (!short) {
    const url = URL.parse(address);
    if (!url || !/^(?:https?|ssh|git):$/.test(url.protocol)) return undefined;
    [host, path] = [url.hostname, url.pathname];
  }
  const parsed = repoRemote.safeParse({
    host: host?.toLowerCase(),
    path: path?.replace(/^\/+|\/+$/g, "").replace(/\.git$/, ""),
  });
  // Written without its scheme, an address has its password where a path would be.
  return parsed.success && !parsed.data.path.includes("@") ? parsed.data : undefined;
}

type Check = { status?: string; conclusion?: string; state?: string };
/** A pull request's checks in one word, from `gh`'s list of them. */
function checksOf(checks: unknown): "pass" | "fail" | "pending" | "none" | null {
  if (!Array.isArray(checks)) return null;
  if (!checks.length) return "none";
  const ended = (checks as Check[]).map(({ status, conclusion, state }) =>
    status && status !== "COMPLETED" ? "PENDING" : conclusion || state || "PENDING",
  );
  if (ended.some((end) => !/^(?:SUCCESS|NEUTRAL|SKIPPED|PENDING|EXPECTED)$/.test(end)))
    return "fail";
  return ended.some((end) => /^(?:PENDING|EXPECTED)$/.test(end)) ? "pending" : "pass";
}

const isFolder = (path: string) =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );

/** On Windows `find` is another program: the one meant comes with Git. */
function findIn(env: Record<string, string>): string | undefined {
  if (!windows) return programOf("find", env);
  const found = gitBash(env);
  if ("missing" in found) return undefined;
  const find = join(dirname(dirname(found.git)), "usr", "bin", "find.exe");
  return onlyOurs(find) ? find : undefined;
}

export type RepositoriesOptions = {
  node: DevpitNode;
  env?: Record<string, string | undefined>;
  exec?: Exec;
  logger?: Logger;
};

/**
 * The repositories of the folders this node allows, as their project's page
 * shows them: read when the cloud asks, and told of when a session begins in
 * one. Nothing is fetched or written, and no program a repository names is run.
 */
export class Repositories {
  private readonly log: Logger;
  private readonly reading = new Map<string, Promise<Repository>>();
  private readonly told = new Set<string>();
  private readonly logged = new Map<string, number>();

  private readonly exec: Exec;

  constructor(private readonly options: RepositoriesOptions) {
    this.exec = limited(options.exec ?? defaultExec, PROGRAMS);
    this.log = options.logger ?? silentLogger;
    options.node.on("repo.query", (query) => this.answer(query));
  }

  private async answer({ id, queryId, folder }: RepoQuery): Promise<void> {
    const { node } = this.options;
    const refuse = (code: string, message: string) => {
      this.refused(code, folder);
      node.sendError({ code, message }, id, queryId);
    };
    const reply = (said: Repository | Pick<RepoState, "refused">) => {
      const state = repoState.safeParse({
        v: PROTOCOL_MAJOR,
        type: "repo.state",
        ...(id ? { re: id } : {}),
        queryId,
        ...said,
      });
      if (state.success) node.send(state.data);
      else refuse("repo_failed", "The repository could not be told.");
    };
    const check = node.allowList.check(folder);
    if (!check.ok || !(await isFolder(check.path))) {
      this.refused("not_allowed", folder);
      return reply({ refused: "not_allowed" });
    }
    let read = this.reading.get(check.path);
    if (!read) {
      if (this.reading.size >= AT_ONCE)
        return refuse("limit", "The node reads as many repositories as it may at once.");
      read = this.read(check.path).finally(() => this.reading.delete(check.path));
      this.reading.set(check.path, read);
    }
    try {
      reply(await read);
    } catch (error) {
      // Its message names the command and how it ended, and nothing the repository wrote.
      this.log.warn("could not read a repository", { error: (error as Error).message });
      refuse("repo_failed", "The repository could not be read.");
    }
  }

  /** Keeps what was asked for and not answered, without flooding the log. */
  private refused(code: string, folder: string): void {
    const now = Date.now();
    for (const [key, at] of this.logged) if (now - at >= LOG_MS) this.logged.delete(key);
    const key = `${code} ${folder}`;
    if (this.logged.has(key) || this.logged.size > LOG_FOLDERS) return;
    this.logged.set(key, now);
    if (this.logged.size > LOG_FOLDERS)
      this.log.warn("more repositories refused than are logged; leaving the next ones out", {
        folders: LOG_FOLDERS,
      });
    else this.log.warn("did not read a repository", { code, folder });
  }

  /** Tells the cloud of a folder a session works in, once while the node runs. */
  async seen(folder: string): Promise<void> {
    const { node } = this.options;
    const check = node.allowList.check(folder);
    if (!check.ok || this.told.has(check.path)) return;
    this.told.add(check.path);
    try {
      const found = await this.steady(check.path, (place) => this.remote(place));
      const [place, remote] = found ?? [];
      node.send({
        v: PROTOCOL_MAJOR,
        type: "folder.seen",
        folder: check.path,
        ...(place ? { repo: { root: place.root, ...(remote ? { remote } : {}) } } : {}),
      });
    } catch (error) {
      this.told.delete(check.path);
      this.log.warn("could not tell of a folder", { error: (error as Error).message });
    }
  }

  async read(folder: string): Promise<Repository> {
    const found = await this.steady(folder, async (place) => {
      const [named, commits, remote] = await Promise.all([
        this.git(place, ["symbolic-ref", "-q", "--short", "HEAD"], [0, 1]),
        this.commits(place),
        this.remote(place),
      ]);
      const branch = named.code === 0 ? named.stdout.trimEnd() : undefined;
      const [upstream, dirty] = await Promise.all([
        branch && commits.length ? this.upstream(place, branch) : undefined,
        this.dirty(place),
      ]);
      return { branch, commits, remote, upstream, dirty };
    });
    if (!found) return { git: false };
    const { branch, commits, remote, upstream, dirty } = found[1];
    const prs = remote && (await this.pulls(remote));
    const [newest] = commits;
    return {
      git: true,
      branch: branch === undefined ? null : line(branch, 255),
      ...(newest ? { head: { sha: newest.sha, subject: newest.subject } } : {}),
      ...(upstream ? { upstream } : {}),
      ...(dirty === undefined ? {} : { dirty }),
      commits,
      ...(remote ? { remote } : {}),
      ...(prs ? { prs } : {}),
    };
  }

  /**
   * What `get` reads of the repository a folder is in. It counts only if the
   * repository stood the same before and after, as a session may write there
   * meanwhile; then it is read once more.
   */
  private async steady<T>(
    folder: string,
    get: (place: Place) => Promise<T>,
  ): Promise<[Place, T] | undefined> {
    for (let again = true; ; again = false) {
      const place = await this.find(folder);
      if (!place) return undefined;
      const got = await get(place);
      if (Bun.deepEquals(await this.find(folder), place)) return [place, got];
      if (!again) throw new Error("the repository changed while it was read");
    }
  }

  /**
   * The repository a folder is in, when all git would open of it is allowed.
   * A file or a link in an allowed folder may say that the files, the history
   * or the config are elsewhere: then it is none, as far as the cloud knows.
   */
  private async find(folder: string): Promise<Place | undefined> {
    const at = ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"];
    if (gitAway(folder)) {
      this.refused("outside", folder);
      return undefined;
    }
    const told = await this.run(folder, ["rev-parse", "--path-format=absolute", ...at]);
    if (told.timedOut) throw new Error("git rev-parse took too long");
    if (told.code !== 0) return undefined;
    const paths = told.stdout.replace(/\n$/, "").split("\n");
    const [root, gitDir, common] = paths.map((path) => this.allowed(path));
    if (paths.length === at.length && root && gitDir && common && within(folder, root)) {
      // Looked at first: what is put in its place while it is checked shows too.
      const stood = await this.stood(gitDir, common);
      if ((await this.config({ root, gitDir })) && (await this.ownHistory(gitDir, common)))
        return { root, gitDir, stood };
    }
    this.refused("outside", folder);
    return undefined;
  }

  private allowed(path: string): string | undefined {
    const check = this.options.node.allowList.check(path, { git: true });
    return check.ok ? check.path : undefined;
  }

  /** Which file each thing git opens is, and when it last changed, the folders of the objects too. */
  private async stood(gitDir: string, common: string): Promise<string[]> {
    const objects = join(common, "objects");
    const paths = [gitDir, common, ...openedOf(gitDir, common)];
    const all = [...paths, ...OBJECTS.map((name) => join(objects, name))].map(async (path) => {
      const is = await lstat(path).catch(() => undefined);
      return is ? `${path} ${is.dev} ${is.ino} ${is.ctimeMs}` : path;
    });
    return Promise.all(all);
  }

  /** Whether what git opens there is there: no link, and no other repository's objects borrowed. */
  private async ownHistory(gitDir: string, common: string): Promise<boolean> {
    const opened: string[] = [];
    for (const path of openedOf(gitDir, common))
      if (await lstat(path).catch(() => undefined)) opened.push(path);
    for (const name of ["alternates", "http-alternates"])
      if (await lstat(join(common, "objects", "info", name)).catch(() => undefined)) return false;
    // With no path to look in, find would take the folder it runs in.
    if (!opened.length) return false;
    const find = findIn(this.env());
    if (!find) throw new Error("find not found");
    const links = await this.exec([find, ...opened, "-type", "l", "-print", "-quit"], {
      cwd: "/",
      timeoutMs: GIT_MS,
      env: this.env(),
    });
    if (links.code !== 0) throw new Error("find failed");
    return links.stdout === "";
  }

  /** What its config says that matters here; none when part of it is read from a file not allowed. */
  private async config(
    place: Pick<Place, "root" | "gitDir">,
  ): Promise<{ filters: string[]; fetches: boolean } | undefined> {
    const list = ["config", "--show-scope", "--show-origin", "--name-only", "-z", "--list"];
    const told = (await this.git(place, list)).stdout.split("\0");
    const filters = new Set<string>();
    let fetches = false;
    for (let i = 0; i + 2 < told.length; i += 3) {
      const [scope = "", origin = "", name = ""] = told.slice(i, i + 3);
      const filter = FILTER.exec(name)?.[1];
      if (filter !== undefined) filters.add(filter);
      if (/^(?:system|global|command)$/.test(scope)) continue;
      // The one Apple's git brings with it; a repository's, and what it includes, are never this.
      if (scope === "unknown" && process.platform === "darwin") continue;
      if (!origin.startsWith("file:")) return undefined;
      // As git opens it: a link is followed before the `..` after it, so nothing is tidied here.
      const named = origin.slice("file:".length);
      if (!this.allowed(isAbsolute(named) ? named : `${place.root}/${named}`)) return undefined;
      fetches ||= FETCHES.test(name);
    }
    return { filters: [...filters], fetches };
  }

  private async commits(place: Place) {
    const some = await this.git(place, ["rev-parse", "-q", "--verify", "HEAD^{commit}"], [0, 1]);
    if (some.code !== 0) return [];
    const format = "--format=%H%x00%an%x00%ct%x00%s";
    const told = await this.run(place, ["log", "-z", "-n", `${COMMITS}`, "--no-color", format]);
    // One with more text than is read ends early: the commits before that are whole.
    if (told.code !== 0 && !told.truncated) throw new Error("git log failed");
    const fields = told.stdout.split("\0").slice(0, told.truncated ? -1 : undefined);
    const commits: NonNullable<RepoState["commits"]> = [];
    for (let i = 0; i + 3 < fields.length; i += 4) {
      const [sha = "", author = "", at = "", subject = ""] = fields.slice(i, i + 4);
      commits.push({ sha, subject: line(subject, 200), author: line(author, 100), at: moment(at) });
    }
    return commits;
  }

  /**
   * Its remote, as its own config says: no file that one includes, and none of
   * the older places git also looks in, which may be another repository's. The
   * operator's short names for addresses (`insteadOf`) still count.
   */
  private async remote(place: Place): Promise<RepoRemote | undefined> {
    const keys = [
      "config",
      "--no-includes",
      "--local",
      "-z",
      "--get-regexp",
      "^remote\\..*\\.url$",
    ];
    const said = (await this.git(place, keys, [0, 1])).stdout.split("\0").filter(Boolean);
    const named = said.find((entry) => entry.startsWith("remote.origin.url\n")) ?? said[0];
    const url = named?.slice(named.indexOf("\n") + 1).trim();
    if (!url) return undefined;
    // Outside the repository, where only the operator's config is read.
    const address = await this.run("/", ["ls-remote", "--get-url", "--", url]);
    return address.code === 0 ? remoteOf(address.stdout.trim()) : undefined;
  }

  private async upstream(place: Place, branch: string): Promise<RepoState["upstream"]> {
    const format = "--format=%(upstream:short)%00%(upstream:track,nobracket)";
    const told = await this.run(place, ["for-each-ref", format, `refs/heads/${branch}`]);
    const [name = "", track = ""] = told.stdout.trimEnd().split("\0");
    if (told.code !== 0 || !name || track === "gone") return undefined;
    const count = (word: string) => Number(new RegExp(`${word} (\\d+)`).exec(track)?.[1] ?? 0);
    return { name: line(name, 255), ahead: count("ahead"), behind: count("behind") };
  }

  /**
   * How many paths changed, with every content filter off, the operator's own
   * too: git would run one on each changed file, and Git LFS writes what it reads
   * where the repository says. Not counted when one cannot be turned off.
   */
  private async dirty(place: Place): Promise<number | undefined> {
    const config = await this.config(place);
    if (!config) return undefined;
    const { filters, fetches } = config;
    if (fetches || filters.length > 50 || filters.some((name) => !/^[\w.-]+$/.test(name)))
      return undefined;
    const off = filters.flatMap((name) =>
      ["clean=", "smudge=", "process=", "required=false"].flatMap((set) => [
        "-c",
        `filter.${name}.${set}`,
      ]),
    );
    // Git would open what each repository kept inside this one names.
    if ((await gitAwayInside(place.root)) !== "clear") return undefined;
    const flags = ["--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all"];
    const told = await this.run(place, [...off, "status", ...flags]);
    return told.code === 0 ? told.stdout.split("\0").length - 1 : undefined;
  }

  /** The newest pull requests as the operator's own `gh` lists them; none when it does not. */
  private async pulls({ host, path }: RepoRemote): Promise<RepoState["prs"]> {
    const env = this.env("GH_DEBUG", "GH_FORCE_TTY");
    const gh = programOf("gh", env);
    // Its sign-in is for this service; a repository may name any other as its remote.
    if (!gh || host !== "github.com" || !/^[\w.-]+\/[\w.-]+$/.test(path)) return undefined;
    const fields = "number,title,state,isDraft,headRefName,author,url,statusCheckRollup,updatedAt";
    const list = ["pr", "list", "--repo", `${host}/${path}`, "--state", "all"];
    const told = await this.exec([gh, ...list, "--limit", `${PULLS}`, "--json", fields], {
      cwd: "/",
      timeoutMs: GH_MS,
      env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
    });
    if (told.code !== 0) return undefined;
    try {
      return (JSON.parse(told.stdout) as Record<string, unknown>[]).slice(0, PULLS).map((pr) => ({
        number: Number(pr.number),
        title: line(String(pr.title ?? ""), 200),
        state: String(pr.state).toLowerCase() as "open" | "closed" | "merged",
        draft: pr.isDraft === true,
        branch: line(String(pr.headRefName ?? ""), 255) || null,
        author: line(String((pr.author as { login?: string } | null)?.login ?? ""), 100) || null,
        url: String(pr.url ?? "") || null,
        checks: checksOf(pr.statusCheckRollup),
        updatedAt: typeof pr.updatedAt === "string" ? pr.updatedAt : null,
      }));
    } catch {
      return undefined;
    }
  }

  /** The node's environment without what would point a program somewhere else. */
  private env(...without: string[]): Record<string, string> {
    const env = childEnv(this.options.env);
    return Object.fromEntries(
      Object.entries(env).filter(([key]) => !without.some((prefix) => key.startsWith(prefix))),
    );
  }

  /** Runs git in a repository that was found, or in a folder to find one, never above what is allowed. */
  private run(where: string | Pick<Place, "root" | "gitDir">, args: string[]): Promise<ExecResult> {
    const found = typeof where !== "string";
    const cwd = found ? where.root : where;
    const pinned = found ? [`--git-dir=${where.gitDir}`, `--work-tree=${where.root}`] : [];
    const env = this.env("GIT_");
    const git = programOf("git", env);
    if (!git) throw new Error("git not found");
    return this.exec([git, ...INERT, ...pinned, ...args], {
      cwd,
      timeoutMs: GIT_MS,
      env: {
        ...env,
        LC_ALL: "C",
        GIT_CEILING_DIRECTORIES: this.options.node.allowList.ceiling(cwd),
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        // Nothing is fetched, not even an object a partial clone left behind.
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      },
    });
  }

  /** The same, for a command that must end in one of these ways. */
  private async git(
    where: Pick<Place, "root" | "gitDir">,
    args: string[],
    codes = [0],
  ): Promise<ExecResult> {
    const told = await this.run(where, args);
    if (told.timedOut || !codes.includes(told.code)) throw new Error(`git ${args[0]} failed`);
    return told;
  }
}
