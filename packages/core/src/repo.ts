import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  PROTOCOL_MAJOR,
  type RepoQuery,
  type RepoRemote,
  type RepoState,
  repoRemote,
  repoState,
} from "@devpit/protocol";
import { within } from "./allowlist.ts";
import { exec as defaultExec, type Exec, type ExecResult } from "./exec.ts";
import { type Logger, silentLogger } from "./logger.ts";
import { flatten } from "./mcp/data.ts";
import type { DevpitNode } from "./node.ts";
import { childEnv } from "./turns.ts";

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
  "core.hooksPath=/dev/null",
  "-c",
  "log.showSignature=false",
  "-c",
  "i18n.logOutputEncoding=UTF-8",
  // A bare repository planted inside another folder is not taken for one.
  "-c",
  "safe.bareRepository=explicit",
];
/**
 * Settings no flag puts aside, which make `git status` run a program: content
 * filters, and a partial clone, whose missing objects are fetched by a command
 * the repository names. With one of them the changed paths are not counted.
 */
const RUNS =
  /^(?:filter\..*\.(?:clean|smudge|process)|lfs\.extension\..*|extensions\.partialclone|remote\..*\.(?:promisor|partialclonefilter))$/i;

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
  return parsed.success ? parsed.data : undefined;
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

  constructor(private readonly options: RepositoriesOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.on("repo.query", (query) => this.answer(query));
  }

  private async answer({ id, queryId, folder }: RepoQuery): Promise<void> {
    const { node } = this.options;
    const refuse = (code: string, message: string) =>
      node.sendError({ code, message }, id, queryId);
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
    if (!check.ok || !(await isFolder(check.path))) return reply({ refused: "not_allowed" });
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

  /** Tells the cloud of a folder a session works in, once while the node runs. */
  async seen(folder: string): Promise<void> {
    const { node } = this.options;
    const check = node.allowList.check(folder);
    if (!check.ok || this.told.has(check.path)) return;
    this.told.add(check.path);
    try {
      const root = await this.rootOf(check.path);
      const remote = root && (await this.remote(root));
      node.send({
        v: PROTOCOL_MAJOR,
        type: "folder.seen",
        folder: check.path,
        ...(root ? { repo: { root, ...(remote ? { remote } : {}) } } : {}),
      });
    } catch (error) {
      this.told.delete(check.path);
      this.log.warn("could not tell of a folder", { error: (error as Error).message });
    }
  }

  async read(folder: string): Promise<Repository> {
    const root = await this.rootOf(folder);
    if (!root) return { git: false };
    const [named, commits, remote, safe] = await Promise.all([
      this.git(root, ["symbolic-ref", "-q", "--short", "HEAD"], [0, 1]),
      this.commits(root),
      this.remote(root),
      this.inert(root),
    ]);
    const branch = named.code === 0 ? named.stdout.trimEnd() : undefined;
    const [upstream, dirty, prs] = await Promise.all([
      branch && commits.length ? this.upstream(root, branch) : undefined,
      safe ? this.dirty(root) : undefined,
      remote ? this.pulls(remote) : undefined,
    ]);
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
   * The root of the repository a folder is in, when all of it is allowed: the
   * root, and where its history is, which a file in the folder may say is elsewhere.
   */
  private async rootOf(folder: string): Promise<string | undefined> {
    const at = ["--show-toplevel", "--git-common-dir", "--absolute-git-dir"];
    const found = await this.run(folder, ["rev-parse", "--path-format=absolute", ...at]);
    if (found.timedOut) throw new Error("git rev-parse took too long");
    if (found.code !== 0) return undefined;
    const paths = found.stdout.replace(/\n$/, "").split("\n");
    const checks = paths.map((path) => this.options.node.allowList.check(path));
    const [root] = checks;
    if (checks.length !== at.length || checks.some((check) => !check.ok)) return undefined;
    return root?.ok && within(folder, root.path) ? root.path : undefined;
  }

  private async commits(root: string) {
    const some = await this.git(root, ["rev-parse", "-q", "--verify", "HEAD^{commit}"], [0, 1]);
    if (some.code !== 0) return [];
    const format = "--format=%H%x00%an%x00%ct%x00%s";
    const told = await this.run(root, ["log", "-z", "-n", `${COMMITS}`, "--no-color", format]);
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

  private async remote(root: string): Promise<RepoRemote | undefined> {
    const names = (await this.git(root, ["remote"])).stdout.split("\n").filter(Boolean);
    const name = names.includes("origin") ? "origin" : names[0];
    if (!name) return undefined;
    const address = await this.run(root, ["remote", "get-url", "--", name]);
    return address.code === 0 ? remoteOf(address.stdout.trim()) : undefined;
  }

  /** Whether counting changes runs no program the repository itself names. */
  private async inert(root: string): Promise<boolean> {
    const list = ["config", "--show-scope", "--name-only", "-z", "--list"];
    const told = (await this.git(root, list)).stdout.split("\0");
    for (let i = 0; i + 1 < told.length; i += 2)
      if (!/^(?:system|global|command)$/.test(told[i] ?? "") && RUNS.test(told[i + 1] ?? ""))
        return false;
    return true;
  }

  private async upstream(root: string, branch: string): Promise<RepoState["upstream"]> {
    const format = "--format=%(upstream:short)%00%(upstream:track,nobracket)";
    const told = await this.run(root, ["for-each-ref", format, `refs/heads/${branch}`]);
    const [name = "", track = ""] = told.stdout.trimEnd().split("\0");
    if (told.code !== 0 || !name || track === "gone") return undefined;
    const count = (word: string) => Number(new RegExp(`${word} (\\d+)`).exec(track)?.[1] ?? 0);
    return { name: line(name, 255), ahead: count("ahead"), behind: count("behind") };
  }

  private async dirty(root: string): Promise<number | undefined> {
    const flags = ["--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all"];
    const told = await this.run(root, ["status", ...flags]);
    return told.code === 0 ? told.stdout.split("\0").length - 1 : undefined;
  }

  /** The newest pull requests as the operator's own `gh` lists them; none when it does not. */
  private async pulls({ host, path }: RepoRemote): Promise<RepoState["prs"]> {
    const env = this.env("GH_DEBUG", "GH_FORCE_TTY");
    const gh = Bun.which("gh", { PATH: env.PATH ?? "" });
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

  private get exec(): Exec {
    return this.options.exec ?? defaultExec;
  }

  /** The node's environment without what would point a program somewhere else. */
  private env(...without: string[]): Record<string, string> {
    const env = childEnv(this.options.env);
    return Object.fromEntries(
      Object.entries(env).filter(([key]) => !without.some((prefix) => key.startsWith(prefix))),
    );
  }

  /** Runs git in a folder, never looking for a repository above what is allowed. */
  private run(cwd: string, args: string[]): Promise<ExecResult> {
    const env = this.env("GIT_");
    const git = Bun.which("git", { PATH: env.PATH ?? "" });
    if (!git) throw new Error("git not found");
    const [highest = cwd] = this.options.node.allowList
      .list()
      .filter((allowed) => within(cwd, allowed))
      .sort((a, b) => a.length - b.length);
    return this.exec([git, ...INERT, ...args], {
      cwd,
      timeoutMs: GIT_MS,
      env: {
        ...env,
        LC_ALL: "C",
        GIT_CEILING_DIRECTORIES: dirname(highest),
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        // Nothing is fetched, not even an object a partial clone left behind.
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
      },
    });
  }

  /** The same, for a command that must end in one of these ways. */
  private async git(cwd: string, args: string[], codes = [0]): Promise<ExecResult> {
    const told = await this.run(cwd, args);
    if (told.timedOut || !codes.includes(told.code)) throw new Error(`git ${args[0]} failed`);
    return told;
  }
}
