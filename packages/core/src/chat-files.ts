import { constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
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
import { tryCanonical } from "./canonical.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";
import { inScope } from "./scope.ts";
import { secretName } from "./sessions/secret-names.ts";

/** The paths each agent named that are kept, the newest. */
const NAMED_PER_AGENT = 256;
/** Agents whose paths are kept, the latest. */
const AGENTS_KEPT = 64;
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

/** An absolute path in text: one a CLI wrote, quoted or not. */
const PATHS = /(?:^|[\s"'`([<=:])(\/[^\s"'`)\]>|*?]+|[A-Za-z]:[\\/][^\s"'`)\]>|*?]+)/g;

type Named = { scope: AgentScope | undefined; paths: Set<string> };

/**
 * The files agents named or wrote in their turns on this computer, the only ones
 * the cloud may ask for (`files.read`): never a path it chose itself.
 */
export class NamedFiles {
  private readonly agents = new Map<string, Named>();

  /** Notes the absolute paths in what an agent wrote or a tool it called was given. */
  note(agentId: string, scope: AgentScope | undefined, said: unknown): void {
    const found: string[] = [];
    const walk = (value: unknown, depth: number) => {
      if (typeof value === "string") {
        for (const match of value.matchAll(PATHS)) found.push(match[1] as string);
        if (isAbsolute(value) && !/\s/.test(value)) found.push(value);
      } else if (value && typeof value === "object" && depth < 4)
        for (const item of Object.values(value)) walk(item, depth + 1);
    };
    walk(said, 0);
    if (!found.length) return;
    const named = this.agents.get(agentId) ?? { scope, paths: new Set<string>() };
    this.agents.delete(agentId);
    this.agents.set(agentId, { ...named, scope });
    if (this.agents.size > AGENTS_KEPT)
      this.agents.delete(this.agents.keys().next().value as string);
    for (const raw of found) {
      if (raw.length > 4096) continue;
      const path = resolve(raw.replace(/[.,;:!]+$/, ""));
      named.paths.delete(path);
      named.paths.add(path);
    }
    while (named.paths.size > NAMED_PER_AGENT)
      named.paths.delete(named.paths.values().next().value as string);
  }

  /** The scope an agent was last seen with, when it named `path`. */
  of(agentId: string, path: string): { scope: AgentScope | undefined } | undefined {
    const named = this.agents.get(agentId);
    return named?.paths.has(resolve(path)) ? { scope: named.scope } : undefined;
  }
}

export type ChatFilesOptions = {
  node: Pick<DevpitNode, "announce" | "on" | "send"> & {
    allowList: { check(path: string): FolderCheck };
  };
  named: NamedFiles;
  logger?: Logger;
  now?: () => number;
};

/** Answers `file.query`: a file an agent named, as text or a picture, or why not. */
export class ChatFiles {
  private readonly log: Logger;
  private asked: number[] = [];

  constructor(private readonly options: ChatFilesOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.announce(FILES_READ);
    options.node.on("file.query", (query) => this.answer(query));
  }

  private async answer(query: FileQuery): Promise<void> {
    const said = await this.read(query).catch((error: Error) => {
      this.log.warn("a file the chat asked for could not be read", { error: error.message });
      return { refused: "not_found" as const };
    });
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "file.state",
      queryId: query.queryId,
      path: query.path,
      ...said,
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
    const named = this.options.named.of(query.agentId, path);
    if (!named) return { refused: "not_allowed" };
    if (secretName(path)) return { refused: "sensitive" };
    // Neither reached through a link nor out of where that agent and this computer allow.
    const real = tryCanonical(path);
    if (real === undefined) return { refused: "not_found" };
    if (real !== path) return { refused: "not_allowed" };
    if (!this.options.node.allowList.check(path).ok || !inScope(named.scope, path))
      return { refused: "not_allowed" };
    const mediaType = TYPES[extname(path).toLowerCase()];
    if (!mediaType) return { refused: "not_supported" };
    // Opened first, then judged by what was opened: nothing swapped in meanwhile is read.
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    ).catch(() => undefined);
    if (!file) return { refused: "not_found" };
    try {
      const [is, there] = [await file.stat(), await lstat(path).catch(() => undefined)];
      if (!is.isFile()) return { refused: "not_supported" };
      // A second name of a file elsewhere, or not the file the path names now.
      if (is.nlink !== 1 || !there || there.ino !== is.ino || there.dev !== is.dev)
        return { refused: "not_allowed" };
      const bytes = is.size;
      if (mediaType.startsWith("image/")) {
        if (Math.ceil(bytes / 3) * 4 > MAX_IMAGE_BASE64) return { refused: "too_large", bytes };
        const data = await readUpTo(file, bytes);
        return { mediaType, bytes, data: data.toString("base64") };
      }
      return { mediaType, bytes, ...textOf(await readUpTo(file, MAX_FILE_TEXT), bytes) };
    } finally {
      await file.close();
    }
  }
}

/** A file's text, cut on a whole character within the limit. */
function textOf(head: Buffer, bytes: number): { text: string; truncated?: true } {
  const text = new TextDecoder().decode(head);
  const fits = Buffer.byteLength(text) <= MAX_FILE_TEXT ? text : text.slice(0, -1);
  return { text: fits, ...(bytes > MAX_FILE_TEXT ? { truncated: true as const } : {}) };
}

/** The first `most` bytes of an open file. */
async function readUpTo(file: FileHandle, most: number): Promise<Buffer> {
  const buffer = Buffer.alloc(most);
  const { bytesRead } = await file.read(buffer, 0, most, 0);
  return buffer.subarray(0, bytesRead);
}
