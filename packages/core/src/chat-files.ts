import { constants } from "node:fs";
import { type FileHandle, lstat, open, readlink } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";
import {
  type AgentScope,
  FILES_READ,
  type FileQuery,
  type FileState,
  MAX_FILE_TEXT,
  MAX_IMAGE_BASE64,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import type { FolderCheck } from "./allowlist.ts";
import { tryCanonical, within } from "./canonical.ts";
import { type Logger, silentLogger } from "./logger.ts";
import { endOfNames } from "./mask.ts";
import { maskText } from "./mask-text.ts";
import type { DevpitNode } from "./node.ts";
import { inScope } from "./scope.ts";
import { secretName } from "./sessions/secret-names.ts";
import { isWorktreeOf } from "./worktree.ts";

/** The files of each agent that are kept, the newest. */
const PER_AGENT = 256;
/** Agents whose files are kept, the latest. */
const AGENTS_KEPT = 64;
/** The names of secrets a text may have; a long log has fewer. */
const NAMES_READ = 5000;
/** Questions taken a minute, of all agents. */
const PER_MINUTE = 30;

const TYPES: Record<string, NonNullable<FileState["mediaType"]>> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/plain",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * Files of settings, sign-ins or codes that often hold a secret. A session may work with
 * them, so its guard lets them be; the chat has no need to show them.
 */
const PRIVATE = new RegExp(
  `^(?:${[
    "\\.?mcp\\.json",
    "\\.claude\\.json",
    "(?:.+\\.)?local\\.(?:settings\\.)?json",
    "appsettings\\.(?!schema\\.).+\\.json",
    ".+\\.tfvars\\.json",
    "env\\.json",
    "s?ftp\\.json",
    "wallet\\.json",
    "storage[_-]?state\\.json",
    ".*adminsdk.*",
    "(?:.+[._-])?cookies?\\.(?:json|txt)",
    ".*(?:recovery|backup)[_-]?codes?.*",
    ".*seed[_-]?phrases?.*",
    ".*c[oó]digos?[ _-]?(?:de[ _-]?)?(?:recupera[cç][aã]o|backup).*",
    ".*frase[ _-]?(?:semente|secreta).*",
    "(?:.+[._-])?(?:keys?|chaves?)\\.(?:json|txt|csv)",
  ].join("|")})$`,
  "i",
);

/** Of a Mac, whose system then opens nothing that is reached through a link (`O_NOFOLLOW_ANY`). */
export const NO_LINK = process.platform === "darwin" ? 0x20000000 : (constants.O_NOFOLLOW ?? 0);

/** The tools of Claude Code that read or write the one file they are given. */
export const FILE_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"] as const;

/** A session's folder that is a git worktree of a repository in its agent's scope. */
type Worktree = { folder: string; of: string };
type Touched = {
  /** Unset until a turn or a session start says it, so that nothing opens before. */
  scope?: { now: AgentScope | undefined };
  paths: Map<string, Worktree | undefined>;
};

/**
 * The files an agent's sessions read or wrote with a tool that ended well, the only ones the
 * cloud may ask for (`files.read`): never a path from a text, a tool's result or the cloud.
 * Kept in memory, by the node of one account.
 */
export class TouchedFiles {
  private readonly agents = new Map<string, Touched>();

  /** The scope an agent has now, which holds for what it touched before too. */
  scoped(agentId: string, scope: AgentScope | undefined): void {
    this.latest(agentId).scope = { now: scope };
  }

  /** Notes the file a tool read or wrote; not one that is reached through a link. */
  touch(agentId: string, call: { tool?: unknown; path?: unknown }, worktree?: Worktree): void {
    const { tool, path } = call;
    if (!(FILE_TOOLS as readonly unknown[]).includes(tool)) return;
    if (typeof path !== "string" || path.length > 4096 || !isAbsolute(path)) return;
    const file = resolve(path);
    if (tryCanonical(file) !== file) return;
    const { paths } = this.latest(agentId);
    paths.delete(file);
    paths.set(file, worktree);
    if (paths.size > PER_AGENT) paths.delete(paths.keys().next().value as string);
  }

  /** What is kept of an agent, now the last to be given up. */
  private latest(agentId: string): Touched {
    const agent = this.agents.get(agentId) ?? { paths: new Map<string, Worktree | undefined>() };
    this.agents.delete(agentId);
    this.agents.set(agentId, agent);
    if (this.agents.size > AGENTS_KEPT)
      this.agents.delete(this.agents.keys().next().value as string);
    return agent;
  }

  /** Whether an agent touched `path`, and it is still in the folders that agent has now. */
  allows(agentId: string, path: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent?.scope || !agent.paths.has(path)) return false;
    const { now } = agent.scope;
    if (inScope(now, path)) return true;
    const worktree = agent.paths.get(path);
    return (
      worktree !== undefined &&
      within(path, worktree.folder) &&
      inScope(now, worktree.of) &&
      isWorktreeOf(worktree.folder, worktree.of)
    );
  }
}

export type ChatFilesOptions = {
  node: Pick<DevpitNode, "announce" | "on" | "send"> & {
    allowList: { check(path: string): FolderCheck };
  };
  touched: TouchedFiles;
  logger?: Logger;
  now?: () => number;
};

/** Answers `file.query`: a file an agent read or wrote, as text or a picture, or why not. */
export class ChatFiles {
  private readonly log: Logger;
  private asked: number[] = [];

  constructor(private readonly options: ChatFilesOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.announce(FILES_READ);
    options.node.on("file.query", (query) => this.answer(query));
  }

  private async answer(query: FileQuery): Promise<void> {
    const said = await this.read(query).catch((error: NodeJS.ErrnoException) => {
      this.log.warn("a file the chat asked for could not be read", { code: error.code });
      return { refused: "not_found" as const };
    });
    const tell = (answer: typeof said) =>
      this.options.node.send({
        v: PROTOCOL_MAJOR,
        type: "file.state",
        queryId: query.queryId,
        path: query.path,
        ...answer,
      });
    // Text of odd characters grows on its way, past what one message may hold.
    const sent = tell(said) ? said.refused : "too_large";
    if (sent === "too_large" && !said.refused) tell({ refused: sent, bytes: said.bytes });
    // Which file it was stays out of the log.
    this.log.info("the chat asked for a file", {
      agentId: query.agentId,
      queryId: query.queryId,
      answer: sent ?? "shown",
    });
  }

  private async read(
    query: FileQuery,
  ): Promise<Omit<FileState, "v" | "type" | "queryId" | "path">> {
    const now = (this.options.now ?? Date.now)();
    this.asked = this.asked.filter((at) => now - at < 60_000);
    if (this.asked.length >= PER_MINUTE) return { refused: "rate_limited" };
    this.asked.push(now);
    const path = resolve(query.path);
    if (!this.options.touched.allows(query.agentId, path)) return { refused: "not_allowed" };
    if (secretName(path) || PRIVATE.test(basename(path).normalize("NFC")))
      return { refused: "sensitive" };
    // Neither reached through a link nor out of where this computer allows.
    const real = tryCanonical(path);
    if (real === undefined) return { refused: "not_found" };
    if (real !== path) return { refused: "not_allowed" };
    if (!this.options.node.allowList.check(path).ok) return { refused: "not_allowed" };
    const mediaType = TYPES[extname(path).toLowerCase()];
    if (!mediaType) return { refused: "not_supported" };
    // Opened first, then judged by what was opened: nothing swapped in meanwhile is read.
    const file = await open(path, constants.O_RDONLY | NO_LINK | (constants.O_NONBLOCK ?? 0)).catch(
      () => undefined,
    );
    if (!file) return { refused: "not_found" };
    try {
      const [is, there] = [await file.stat(), await lstat(path).catch(() => undefined)];
      if (!is.isFile()) return { refused: "not_supported" };
      // A second name of a file elsewhere, or not the file the path names now.
      if (is.nlink !== 1 || !there || there.ino !== is.ino || there.dev !== is.dev)
        return { refused: "not_allowed" };
      // A folder on the way swapped for a link just before it was opened.
      if ((await openedAt(file, path)) !== path) return { refused: "not_allowed" };
      const bytes = is.size;
      if (mediaType.startsWith("image/")) {
        if (Math.ceil(bytes / 3) * 4 > MAX_IMAGE_BASE64) return { refused: "too_large", bytes };
        const data = await readUpTo(file, bytes);
        return { mediaType, bytes, data: data.toString("base64") };
      }
      const head = await readUpTo(file, MAX_FILE_TEXT);
      if (head.includes(0)) return { refused: "not_supported" };
      return { mediaType, bytes, ...textOf(head, bytes, /\.csv$/i.test(path)) };
    } finally {
      await file.close();
    }
  }
}

/** Where an open file is: what the system says, or else where its path leads now. */
async function openedAt(file: FileHandle, path: string): Promise<string | undefined> {
  if (process.platform !== "linux") return tryCanonical(path);
  return readlink(`/proc/self/fd/${file.fd}`).catch(() => undefined);
}

/** A file's text within the limit, with what looks like a secret in it hidden. */
function textOf(head: Buffer, bytes: number, csv: boolean): { text: string; truncated?: true } {
  let text = new TextDecoder().decode(head);
  // Cut after a whole word or value: a part of a secret does not look like one.
  if (bytes > head.length)
    text = text.slice(0, text.search(/[\s"',;][^\s"',;]*$/) + 1 || undefined);
  // Each name costs time to judge: a text of nothing else is shown up to there.
  const end = endOfNames(text, NAMES_READ);
  if (end !== undefined) text = text.slice(0, end);
  text = maskText(text, csv);
  const fits = Buffer.byteLength(text) <= MAX_FILE_TEXT;
  if (!fits) text = new TextDecoder().decode(Buffer.from(text).subarray(0, MAX_FILE_TEXT - 3));
  return {
    text,
    ...(bytes > head.length || end !== undefined || !fits ? { truncated: true as const } : {}),
  };
}

/** The first `most` bytes of an open file. */
async function readUpTo(file: FileHandle, most: number): Promise<Buffer> {
  const buffer = Buffer.alloc(most);
  const { bytesRead } = await file.read(buffer, 0, most, 0);
  return buffer.subarray(0, bytesRead);
}
