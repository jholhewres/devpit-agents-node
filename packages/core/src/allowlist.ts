import { lstatSync, readlinkSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { absolutePath } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";

const MAX_FOLDERS = 256;
/** How often a running node re-reads the file, in case a change event was missed. */
const POLL_MS = 2000;
const MAX_LINKS = 40;

const stored = z.object({ folders: z.array(z.string()).max(MAX_FOLDERS) });

export type FolderCheck = { ok: true; path: string } | { ok: false; reason: string };
/** Why a watch reported an error: the file could not be read (the list is now empty), change events are unavailable, or the change callback threw. */
export type WatchErrorKind = "unreadable" | "unwatched" | "callback";
/** What a reload changed: folders granted, revoked, and hand-written entries refused. */
export type AllowListChange = { added: string[]; removed: string[]; refused: string[] };

/** The file changed between our read and our write (another `devpit-node folders`). */
class Conflict extends Error {}

export function within(child: string, parent: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(base);
}

const parts = (path: string) => path.split("/").filter((part) => part && part !== ".");

/**
 * Resolves a path the way the kernel would: one name at a time, following
 * every symlink, including a dangling one, and applying `..` to the folder
 * reached so far. The part past the first missing name is kept as written.
 * Throws past 40 links, and on a `..` after a missing name: the kernel could
 * resolve that only once the name exists, through links not known now.
 */
export function canonical(path: string): string {
  const pending = parts(isAbsolute(path) ? path : `${process.cwd()}/${path}`);
  let real: string = sep;
  let missing = false;
  let links = 0;
  while (pending.length) {
    const name = pending.shift() as string;
    if (name === "..") {
      if (missing) throw new Error("A `..` after a missing folder cannot be resolved.");
      real = dirname(real);
      continue;
    }
    const next = join(real, name);
    if (missing) {
      real = next;
      continue;
    }
    let link = false;
    try {
      link = lstatSync(next).isSymbolicLink();
    } catch (error) {
      // Only a name that is not there is missing; a folder it cannot search hides links.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw new Error(`Cannot resolve ${next}.`);
      missing = true;
      real = next;
      continue;
    }
    if (!link) {
      real = next;
      continue;
    }
    if (++links > MAX_LINKS) throw new Error("Too many symbolic links.");
    const target = readlinkSync(next);
    pending.unshift(...parts(target));
    if (isAbsolute(target)) real = sep;
  }
  return real;
}

/** A canonical path, or why it cannot be resolved. */
function resolveOrWhy(path: string): { real: string } | { why: string } {
  try {
    return { real: canonical(path) };
  } catch (error) {
    return { why: (error as Error).message };
  }
}

/** A canonical path, or undefined when it cannot be resolved. */
export function tryCanonical(path: string): string | undefined {
  const result = resolveOrWhy(path);
  return "real" in result ? result.real : undefined;
}

/**
 * The folders this node may open (ADR-0003). Set on the node itself in the
 * MVP; the cloud cannot change it. Each folder is stored resolved, and checks
 * compare against that stored path, never a fresh resolution of it.
 */
export class AllowList {
  private folders: string[] = [];
  /** The stored entries as last read, to notice a write by another process. */
  private base = "[]";

  constructor(
    private readonly path: string,
    private readonly nodeHome: string,
    private readonly home: string = homedir(),
  ) {}

  /** Reads the file; returns the entries it refused (written by hand, not by `folders add`). */
  async load(): Promise<string[]> {
    // Taken before the read: a write after it is a change `watch` picks up.
    this.loaded = this.fingerprint();
    const entries = await this.readStored();
    this.base = JSON.stringify(entries);
    // An entry written by hand gets the same refusals as `folders add`, minus existence.
    this.folders = entries.filter((f) => this.refusal(f) === undefined);
    return entries.filter((f) => !this.folders.includes(f));
  }

  private async readStored(): Promise<string[]> {
    const data = await readJson(this.path);
    if (data === undefined) return [];
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid allow-list at ${this.path}`);
    return parsed.data.folders;
  }

  list(): string[] {
    return [...this.folders];
  }

  /** Why an already resolved folder may not be on the list, if it may not. */
  private refusal(real: string): string | undefined {
    if (real === sep) return "The filesystem root cannot be allowed.";
    if (!absolutePath.safeParse(real).success || resolve(real) !== real) {
      return `Not a plain absolute path: ${real}`;
    }
    const home = tryCanonical(this.home) ?? this.home;
    if (real === home) {
      return "The home folder itself cannot be allowed; allow a folder inside it.";
    }
    if (within(home, real)) return "A folder holding the home folder cannot be allowed.";
    const nodeHome = tryCanonical(this.nodeHome) ?? this.nodeHome;
    if (within(nodeHome, real) || within(real, nodeHome)) {
      return "A folder holding the node's own state cannot be allowed.";
    }
    return undefined;
  }

  /** Why a folder cannot be allowed, or its canonical path. */
  validate(folder: string): FolderCheck {
    if (!folder) return { ok: false, reason: "No folder given." };
    const resolved = resolveOrWhy(folder);
    if ("why" in resolved) return { ok: false, reason: resolved.why };
    const real = resolved.real;
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(real);
    } catch {
      return { ok: false, reason: `The folder does not exist: ${real}` };
    }
    if (!stat.isDirectory()) return { ok: false, reason: `Not a folder: ${real}` };
    const refusal = this.refusal(real);
    return refusal ? { ok: false, reason: refusal } : { ok: true, path: real };
  }

  async add(folder: string): Promise<FolderCheck> {
    const check = this.validate(folder);
    if (!check.ok) return check;
    return this.retrying(async () => {
      await this.load();
      if (this.folders.includes(check.path)) return check;
      if (this.folders.length >= MAX_FOLDERS)
        return { ok: false, reason: `The allow-list is full (${MAX_FOLDERS} folders).` };
      await this.save([...this.folders, check.path]);
      return check;
    });
  }

  async remove(folder: string): Promise<boolean> {
    const target = tryCanonical(folder);
    return this.retrying(async () => {
      await this.load();
      const next = this.folders.filter((f) => f !== target && f !== resolve(folder));
      if (next.length === this.folders.length) return false;
      await this.save(next);
      return true;
    });
  }

  /** Runs a read-change-write again when another process wrote the file in between. */
  private async retrying<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof Conflict) || attempt >= 4) throw error;
      }
    }
  }

  private async save(folders: string[]): Promise<void> {
    if (JSON.stringify(await this.readStored()) !== this.base) {
      throw new Conflict("The allow-list changed while it was being edited.");
    }
    await writePrivateFile(this.path, `${JSON.stringify({ folders }, null, 2)}\n`);
    this.folders = folders;
    this.base = JSON.stringify(folders);
  }

  /** Accepts a path only when, symlinks resolved, it is an allowed folder or inside one. */
  check(path: string): FolderCheck {
    if (typeof path !== "string" || !isAbsolute(path)) {
      return { ok: false, reason: "The path must be absolute." };
    }
    if (path.includes("\0")) return { ok: false, reason: "Invalid path." };
    // The reason names the path as asked, never where its links lead.
    const refused = { ok: false as const, reason: `Not in the node's allow-list: ${path}` };
    const real = tryCanonical(path);
    if (!real) return refused;
    for (const folder of this.folders) {
      if (within(real, folder)) return { ok: true, path: real };
    }
    return refused;
  }

  /**
   * Calls back when the file changes on disk (`devpit-node folders` from
   * another process). Change events are backed by a poll, so a removal always
   * arrives. A file that can no longer be read empties the list: it fails closed.
   */
  watch(
    onChange: (change: AllowListChange) => void,
    onError: (error: Error, kind: WatchErrorKind) => void = () => {},
    options: { events?: boolean; pollMs?: number } = {},
  ): () => void {
    const dir = dirname(this.path);
    const name = basename(this.path);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: ReturnType<typeof watch> | undefined;
    let seen = this.loaded ?? this.fingerprint();
    // Reloads run one at a time, so an older read can never land after a newer one.
    let chain: Promise<void> = Promise.resolve();
    const report = (before: string[], refused: string[]) => {
      const after = this.folders;
      onChange({
        added: after.filter((f) => !before.includes(f)),
        removed: before.filter((f) => !after.includes(f)),
        refused,
      });
    };
    const reload = () => {
      chain = chain
        .then(async () => {
          seen = this.fingerprint();
          const before = this.list();
          let refused: string[] = [];
          try {
            refused = await this.load();
          } catch (error) {
            // Only a failed read empties the list; a failing callback below does not.
            this.folders = [];
            onError(error as Error, "unreadable");
          }
          try {
            report(before, refused);
          } catch (error) {
            // Reported, and later reloads still run.
            onError(error as Error, "callback");
          }
        })
        .catch(() => {});
    };
    const soon = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(reload, 50);
    };
    try {
      if (options.events !== false) {
        watcher = watch(dir, (_event, file) => {
          if (!file || file === name) soon();
        });
      }
    } catch (error) {
      // Not fatal: the poll below still picks up every change.
      onError(error as Error, "unwatched");
    }
    const poll = setInterval(() => {
      if (this.fingerprint() !== seen) soon();
    }, options.pollMs ?? POLL_MS);
    return () => {
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      watcher?.close();
    };
  }

  /** The file as the last `load` found it. */
  private loaded: string | undefined;

  private fingerprint(): string {
    try {
      const info = statSync(this.path);
      return `${info.ino}:${info.mtimeMs}:${info.size}`;
    } catch {
      return "none";
    }
  }
}
