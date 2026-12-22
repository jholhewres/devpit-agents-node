import { constants } from "node:fs";
import { type FileHandle, lstat, open, opendir, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  absolutePath,
  FOLDERS_SUGGEST,
  type FolderSource,
  type FoldersQuery,
  folderSource,
  foldersFound,
  MAX_SUGGESTED_FOLDERS,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import { z } from "zod";
import type { AllowList } from "./allowlist.ts";
import { isRoot, tryCanonical, within } from "./canonical.ts";
import { claudeConfigDir } from "./claude/conversations.ts";
import { profileFolders } from "./config.ts";
import { readJson, writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";
import type { NodePaths } from "./paths.ts";
import { windows } from "./windows/path.ts";

/** What one look may cost; past any of these what it found is `partial`. */
export const SUGGEST_LIMITS = {
  /** Folders of Claude Code's `projects`, the latest changed. */
  claudeFolders: 512,
  /** Sessions read in each, the latest: a folder of `projects` may hold those of several. */
  claudeFiles: 3,
  codexFiles: 500,
  /** Of one file, from its start. */
  fileBytes: 256 * 1024,
  totalBytes: 32 * 1024 * 1024,
  ms: 2000,
};
export type SuggestLimits = typeof SUGGEST_LIMITS;

/** Read at a time: a session names its folder in its first lines. */
const CHUNK = 16 * 1024;
/** No file by which git says where a worktree belongs is near this. */
const GIT_FILE = 4096;
/** How long a folder may take to say it is there: one on a disk that is away never does. */
const ANSWER_MS = 250;
/** Such folders asked about and not answered yet, past which no other is. */
const UNANSWERED = 4;

const consented = z.object({ outside: z.boolean() });

/**
 * Whether the cloud may be told the paths of folders outside the allow-list, and not
 * only how many there are. The operator says so on this computer; no message does.
 */
export class OutsideFoldersConsent {
  constructor(private readonly path: string) {}

  /** Read on every call, so `devpit-node folders suggest deny` applies at once. */
  async allowed(): Promise<boolean> {
    const parsed = consented.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success && parsed.data.outside;
  }

  async set(allowed: boolean): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify({ outside: allowed }, null, 2)}\n`);
  }
}

/** A line of a CLI's session, when it is one JSON object. */
function record(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The folder a line of a Claude Code session says it was written in: its own `cwd`, none inside it. */
export function claudeCwd(line: string): string | undefined {
  const cwd = record(line)?.cwd;
  return typeof cwd === "string" && isAbsolute(cwd) ? cwd : undefined;
}

/** The folder of a Codex session, which its first line alone says. */
export function codexCwd(line: string): string | undefined {
  const first = record(line);
  const payload = first?.type === "session_meta" ? first.payload : undefined;
  const cwd =
    payload && typeof payload === "object" ? (payload as { cwd?: unknown }).cwd : undefined;
  return typeof cwd === "string" && isAbsolute(cwd) ? cwd : undefined;
}

/** A folder the operator worked in: its real path, the CLIs that say so and when it was last used. */
export type UsedFolder = { path: string; sources: FolderSource[]; usedAt: string };
export type UsedFolders = { folders: UsedFolder[]; partial: boolean };

type Session = { file: string; source: FolderSource; at: number };

/** One look's time and bytes. Whatever is cut by them marks it `partial`. */
class Look {
  partial = false;
  bytes: number;
  readonly buffer: Buffer;
  private readonly began: number;

  constructor(
    readonly limits: SuggestLimits,
    private readonly now: () => number,
  ) {
    this.bytes = limits.totalBytes;
    this.buffer = Buffer.allocUnsafe(limits.fileBytes);
    this.began = now();
  }

  /** What is left of a share of the time. */
  left(share = 1): number {
    return this.began + this.limits.ms * share - this.now();
  }

  over(share = 1): boolean {
    if (this.left(share) > 0 && this.bytes > 0) return false;
    this.partial = true;
    return true;
  }
}

const isThere = (path: string) => lstat(path).catch(() => undefined);
const newest = <T extends { at: number }>(all: T[]) => all.sort((a, b) => b.at - a.at);

/** The names in a folder, as many as a share of the time gives: one may hold any number. */
async function namesOf(folder: string, look: Look, share: number): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const { name } of await opendir(folder, { bufferSize: 256 })) {
      if (look.over(share)) break;
      names.push(name);
    }
  } catch {
    // Gone, or not to be read: what it gave until then.
  }
  return names;
}

/**
 * Opened first, then judged by what was opened: never a link, and never waits for a
 * pipe's writer. Nor through one: the folders above it were looked at earlier, and one
 * may have been put in the place of any since. `path` is a real one but for that.
 */
async function openFile(path: string): Promise<FileHandle | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => undefined);
  if (!file) return undefined;
  try {
    const is = await file.stat();
    if (is.isFile() && tryCanonical(path) === (windows ? path.replaceAll("\\", "/") : path)) {
      const there = await lstat(path);
      if (there.ino === is.ino && there.dev === is.dev) return file;
    }
  } catch {
    // Gone since: as if it had not been there.
  }
  await file.close();
  return undefined;
}

export type FolderSuggestionsOptions = {
  paths: Pick<NodePaths, "config" | "home">;
  env: Record<string, string | undefined>;
  /** The person's home. */
  home?: string;
  limits?: Partial<SuggestLimits>;
  now?: () => number;
};

/**
 * The project folders the operator already uses, by the sessions Claude Code and Codex
 * keep on this computer. Of each session only its `cwd` and the time of its file are
 * taken; what was said in it is neither kept, returned nor logged.
 */
export class FolderSuggestions {
  private looking: Promise<UsedFolders> | undefined;
  /** Folders asked about that have not answered. */
  private readonly unanswered = new Set<string>();

  constructor(private readonly options: FolderSuggestionsOptions) {}

  /** One look at a time: who asks meanwhile gets what it finds. */
  find(): Promise<UsedFolders> {
    this.looking ??= this.look().finally(() => {
      this.looking = undefined;
    });
    return this.looking;
  }

  private get home(): string {
    const home = this.options.home ?? (this.options.env.HOME || homedir());
    return tryCanonical(home) ?? home;
  }

  /** The config folders of each CLI: those the node runs it with, and the operator's own. */
  private roots(): Record<FolderSource, string[]> {
    const { env, paths } = this.options;
    const home = this.options.home ?? (env.HOME || homedir());
    let claude: string[];
    try {
      claude = profileFolders(paths.config, env);
    } catch {
      claude = [claudeConfigDir(env)];
    }
    const real = (all: string[]) => [
      ...new Set(all.flatMap((folder) => tryCanonical(folder) ?? [])),
    ];
    return {
      claude: real([...claude, join(home, ".claude")]),
      codex: real([env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, ".codex")]),
    };
  }

  private async look(): Promise<UsedFolders> {
    const look = new Look(
      { ...SUGGEST_LIMITS, ...this.options.limits },
      this.options.now ?? (() => performance.now()),
    );
    const roots = this.roots();
    // Codex's first, as its list is the shorter: a very long one of Claude Code's leaves it out of none.
    const sessions = newest([
      ...(await this.codexSessions(roots.codex, look)),
      ...(await this.claudeSessions(roots.claude, look)),
    ]);
    const left = this.leftOut(roots);
    const named = new Map<string, string | undefined>();
    const found = new Map<string, { sources: Set<FolderSource>; at: number }>();
    for (const { file, source, at } of sessions) {
      if (look.over()) break;
      const cwd = await this.cwdOf(file, source, look);
      if (cwd === undefined) continue;
      if (!named.has(cwd)) named.set(cwd, await this.project(cwd, look));
      const path = named.get(cwd);
      if (path === undefined || left(path)) continue;
      const folder = found.get(path) ?? { sources: new Set(), at };
      folder.sources.add(source);
      folder.at = Math.max(folder.at, at);
      found.set(path, folder);
    }
    const today = Date.now();
    return {
      folders: newest([...found].map(([path, folder]) => ({ path, ...folder }))).map(
        ({ path, sources, at }) => ({
          path,
          sources: folderSource.options.filter((source) => sources.has(source)),
          usedAt: new Date(Math.min(Math.max(at, 0), today)).toISOString(),
        }),
      ),
      partial: look.partial,
    };
  }

  /** `projects/<folder>/<session>.jsonl`. A folder's own name says nothing: two paths may give one. */
  private async claudeSessions(roots: string[], look: Look): Promise<Session[]> {
    const { claudeFolders, claudeFiles } = look.limits;
    const folders: { folder: string; at: number }[] = [];
    for (const root of roots) {
      const projects = join(root, "projects");
      if (!(await isThere(projects))?.isDirectory()) continue;
      for (const name of await namesOf(projects, look, 0.5)) {
        if (look.over(0.5)) break;
        const folder = join(projects, name);
        const is = await isThere(folder);
        if (is?.isDirectory()) folders.push({ folder, at: is.mtimeMs });
      }
    }
    if (newest(folders).length > claudeFolders) look.partial = true;
    const sessions: Session[] = [];
    for (const { folder } of folders.slice(0, claudeFolders)) {
      if (look.over(0.5)) break;
      const files: Session[] = [];
      for (const name of await namesOf(folder, look, 0.5)) {
        if (!name.endsWith(".jsonl")) continue;
        if (look.over(0.5)) break;
        const file = join(folder, name);
        const is = await isThere(file);
        if (is?.isFile()) files.push({ file, source: "claude", at: is.mtimeMs });
      }
      if (newest(files).length > claudeFiles) look.partial = true;
      sessions.push(...files.slice(0, claudeFiles));
    }
    return sessions;
  }

  /** `sessions/YYYY/MM/DD/rollout-*.jsonl`, the latest days first. */
  private async codexSessions(roots: string[], look: Look): Promise<Session[]> {
    const { codexFiles } = look.limits;
    const sessions: Session[] = [];
    /** Whether there is more to look for, in the folders under one that are named so, the last first. */
    const walk = async (folder: string, names: RegExp[]): Promise<boolean> => {
      const [name, ...under] = names;
      if (!(await isThere(folder))?.isDirectory()) return true;
      for (const one of (await namesOf(folder, look, 0.25)).sort().reverse()) {
        if (name ? !name.test(one) : !/^rollout-.*\.jsonl$/.test(one)) continue;
        if (look.over(0.25)) return false;
        const path = join(folder, one);
        if (name) {
          if (!(await walk(path, under))) return false;
          continue;
        }
        const is = await isThere(path);
        if (!is?.isFile()) continue;
        if (sessions.length >= codexFiles) {
          look.partial = true;
          return false;
        }
        sessions.push({ file: path, source: "codex", at: is.mtimeMs });
      }
      return true;
    };
    for (const root of roots)
      if (!(await walk(join(root, "sessions"), [/^\d{4}$/, /^\d\d$/, /^\d\d$/]))) break;
    return sessions;
  }

  /** The folder a session names, read a piece at a time and no further than it takes. */
  private async cwdOf(path: string, source: FolderSource, look: Look): Promise<string | undefined> {
    const file = await openFile(path);
    if (!file) return undefined;
    const { buffer } = look;
    try {
      let [length, line, ended] = [0, 0, false];
      while (!ended) {
        const most = Math.min(CHUNK, buffer.length - length, look.bytes);
        if (most <= 0 || look.over()) {
          look.partial = true;
          return undefined;
        }
        const { bytesRead } = await file.read(buffer, length, most, length);
        look.bytes -= bytesRead;
        ended = bytesRead === 0;
        length += bytesRead;
        for (;;) {
          const newline = buffer.subarray(0, length).indexOf(10, line);
          const end = newline === -1 && ended ? length : newline;
          if (end === -1) break;
          const text = buffer.toString("utf8", line, end);
          line = end + 1;
          if (source === "codex") return codexCwd(text);
          const cwd = claudeCwd(text);
          if (cwd !== undefined) return cwd;
          if (newline === -1) break;
        }
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      await file.close().catch(() => {});
    }
  }

  /** Whether a folder is there, given up on when it does not say in time. */
  private async answers(folder: string, look: Look): Promise<boolean> {
    if (this.unanswered.has(folder) || this.unanswered.size >= UNANSWERED) {
      look.partial = true;
      return false;
    }
    this.unanswered.add(folder);
    const asked = stat(folder)
      .then(
        (is) => is.isDirectory(),
        () => false,
      )
      .finally(() => this.unanswered.delete(folder));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((done) => {
      timer = setTimeout(() => done(undefined), ANSWER_MS);
    });
    const said = await Promise.race([asked, late]);
    clearTimeout(timer);
    if (said === undefined) look.partial = true;
    return said ?? false;
  }

  /** The real path of the project a folder is in, or undefined when it is not there. */
  private async project(cwd: string, look: Look): Promise<string | undefined> {
    // On Windows a path is read before the disk is asked: one may name a server.
    if (windows && !tryCanonical(cwd)) return undefined;
    if (!(await this.answers(cwd, look))) return undefined;
    const real = tryCanonical(cwd);
    if (real === undefined) return undefined;
    const { home } = this;
    // A home may be a repository of its own: what is in it is not that one project.
    for (let at = real; !within(home, at) && !isRoot(at); at = dirname(at)) {
      const git = join(at, ".git");
      const is = await isThere(git);
      if (is?.isFile()) return (await mainCheckout(at)) ?? at;
      if (is?.isSymbolicLink() || (is?.isDirectory() && (await isThere(join(git, "HEAD")))))
        return at;
    }
    return real;
  }

  /** Tells what is never a project: a disk, the home, the node's folders, the CLIs' and temporary ones. */
  private leftOut(roots: Record<FolderSource, string[]>): (path: string) => boolean {
    const { env, paths } = this.options;
    const { home } = this;
    const real = (all: string[]) => all.map((folder) => tryCanonical(folder) ?? folder);
    const inside = real([
      paths.home,
      join(home, ".devpit-node"),
      join(home, ".devpit-node-dev"),
      join(home, ".codex"),
      ...roots.claude,
      ...roots.codex,
    ]);
    const temporary = real([
      tmpdir(),
      ...(env.TMPDIR && isAbsolute(env.TMPDIR) ? [env.TMPDIR] : []),
      ...(windows ? [] : ["/tmp", "/var/tmp", "/dev/shm"]),
    ]);
    // A home may itself be in one, as a test's is: what is in the home is no temporary folder then.
    const passing = (path: string) =>
      temporary.some(
        (folder) => within(path, folder) && !(within(home, folder) && within(path, home)),
      );
    const node = real([paths.home]);
    return (path) =>
      isRoot(path) ||
      !absolutePath.safeParse(path).success ||
      within(home, path) ||
      node.some((folder) => within(folder, path)) ||
      inside.some((folder) => within(path, folder)) ||
      passing(path);
  }
}

/** The text of a small file of git's, never through a link. */
async function gitText(path: string): Promise<string | undefined> {
  const file = await openFile(path);
  if (!file) return undefined;
  try {
    const buffer = Buffer.alloc(GIT_FILE + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return bytesRead > GIT_FILE ? undefined : buffer.toString("utf8", 0, bytesRead).trim();
  } catch {
    return undefined;
  } finally {
    await file.close().catch(() => {});
  }
}

/**
 * The main checkout of the worktree at `root`, by git's own files alone. Undefined
 * unless that repository names this worktree back: a `.git` file may say anything.
 */
async function mainCheckout(root: string): Promise<string | undefined> {
  const git = join(root, ".git");
  const led = /^gitdir: ([^\r\n]+)$/.exec((await gitText(git)) ?? "")?.[1];
  const own = led && tryCanonical(resolve(root, led));
  if (!own) return undefined;
  const [back, common] = [
    await gitText(join(own, "gitdir")),
    await gitText(join(own, "commondir")),
  ];
  if (!back || !common || tryCanonical(resolve(own, back)) !== git) return undefined;
  const shared = tryCanonical(resolve(own, common));
  if (!shared || basename(shared) !== ".git" || dirname(dirname(own)) !== shared) return undefined;
  const main = dirname(shared);
  return (await isThere(join(shared, "HEAD")))?.isFile() ? main : undefined;
}

export type SuggestedFoldersOptions = {
  node: Pick<DevpitNode, "announce" | "on" | "sendNow" | "sendError"> & {
    allowList: Pick<AllowList, "check" | "fresh">;
  };
  suggestions: FolderSuggestions;
  consent: OutsideFoldersConsent;
  logger?: Logger;
};

/** Answers `folders.query`: the folders the allow-list opens, and of the others how many. */
export class SuggestedFolders {
  private readonly log: Logger;

  constructor(private readonly options: SuggestedFoldersOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.announce(FOLDERS_SUGGEST);
    options.node.on("folders.query", (query) => this.answer(query));
  }

  private async answer({ id, queryId }: FoldersQuery): Promise<void> {
    const { node, suggestions, consent } = this.options;
    const failed = (why: string) => {
      // Never what failed: its message may name a folder.
      this.log.warn("could not look for project folders", { code: why });
      node.sendError(
        { code: "folders_failed", message: "The project folders could not be looked for." },
        id,
        queryId,
      );
    };
    try {
      const { folders, partial } = await suggestions.find();
      // All asked now, after the look: what was taken back meanwhile is not told, also
      // when the node has not yet noticed that its list was changed.
      const now = await node.allowList.fresh();
      const told = await consent.allowed();
      const all = folders.map((folder) => ({
        ...folder,
        allowed: [node.allowList, now].every((list) => {
          const check = list.check(folder.path);
          // A link put there since leads elsewhere: this path is not the one that is open.
          return check.ok && check.path === folder.path;
        }),
      }));
      const open = all.filter((folder) => folder.allowed);
      const outside = all.filter((folder) => !folder.allowed);
      const named = [...open, ...(told ? outside : [])];
      const found = foldersFound.safeParse({
        v: PROTOCOL_MAJOR,
        type: "folders.found",
        ...(id ? { re: id } : {}),
        queryId,
        folders: named.slice(0, MAX_SUGGESTED_FOLDERS),
        outside: outside.length,
        partial: partial || named.length > MAX_SUGGESTED_FOLDERS,
      });
      // Never queued: by the next connection its consent may be gone.
      if (found.success) node.sendNow(found.data);
      else failed("invalid");
    } catch (error) {
      failed((error as NodeJS.ErrnoException).code ?? "unknown");
    }
  }
}
