import { realpathSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";

const stored = z.object({ folders: z.array(z.string()).max(256) });

export type FolderCheck = { ok: true; path: string } | { ok: false; reason: string };

function within(child: string, parent: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(base);
}

/**
 * Resolves a path through every symlink. A missing tail is resolved from its
 * nearest existing ancestor, so a link anywhere on the way is still followed.
 */
export function canonical(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length ? join(real, ...missing.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * The folders this node may open (ADR-0003). Set on the node itself in the
 * MVP; the cloud cannot change it. Every check resolves symlinks.
 */
export class AllowList {
  private folders: string[] = [];

  constructor(
    private readonly path: string,
    private readonly nodeHome: string,
    private readonly home: string = homedir(),
  ) {}

  async load(): Promise<void> {
    const data = await readJson(this.path);
    if (data === undefined) {
      this.folders = [];
      return;
    }
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid allow-list at ${this.path}`);
    this.folders = parsed.data.folders.filter((f) => isAbsolute(f));
  }

  list(): string[] {
    return [...this.folders];
  }

  /** Why a folder cannot be allowed, or its canonical path. */
  validate(folder: string): FolderCheck {
    if (!folder) return { ok: false, reason: "No folder given." };
    const real = canonical(folder);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(real);
    } catch {
      return { ok: false, reason: `The folder does not exist: ${real}` };
    }
    if (!stat.isDirectory()) return { ok: false, reason: `Not a folder: ${real}` };
    if (real === sep) return { ok: false, reason: "The filesystem root cannot be allowed." };
    if (real === canonical(this.home)) {
      return {
        ok: false,
        reason: "The home folder itself cannot be allowed; allow a folder inside it.",
      };
    }
    const nodeHome = canonical(this.nodeHome);
    if (within(nodeHome, real) || within(real, nodeHome)) {
      return { ok: false, reason: "A folder holding the node's own state cannot be allowed." };
    }
    return { ok: true, path: real };
  }

  async add(folder: string): Promise<FolderCheck> {
    const check = this.validate(folder);
    if (!check.ok) return check;
    await this.load();
    if (!this.folders.includes(check.path)) {
      if (this.folders.length >= 256)
        return { ok: false, reason: "The allow-list is full (256 folders)." };
      await this.save([...this.folders, check.path]);
    }
    return check;
  }

  async remove(folder: string): Promise<boolean> {
    await this.load();
    const target = canonical(folder);
    const next = this.folders.filter((f) => f !== target && f !== resolve(folder));
    if (next.length === this.folders.length) return false;
    await this.save(next);
    return true;
  }

  private async save(folders: string[]): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify({ folders }, null, 2)}\n`);
    this.folders = folders;
  }

  /** Accepts a path only when, symlinks resolved, it is an allowed folder or inside one. */
  check(path: string): FolderCheck {
    if (typeof path !== "string" || !isAbsolute(path)) {
      return { ok: false, reason: "The path must be absolute." };
    }
    if (path.includes("\0")) return { ok: false, reason: "Invalid path." };
    const real = canonical(path);
    for (const folder of this.folders) {
      if (within(real, canonical(folder))) return { ok: true, path: real };
    }
    return { ok: false, reason: `Not in the node's allow-list: ${real}` };
  }

  /** Calls back when the file changes on disk (`devpit-node folders` from another process). */
  watch(onChange: () => void): () => void {
    const dir = dirname(this.path);
    const name = basename(this.path);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: ReturnType<typeof watch> | undefined;
    try {
      watcher = watch(dir, (_event, file) => {
        if (file && file !== name) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          this.load().then(onChange, () => {});
        }, 50);
      });
    } catch {
      return () => {};
    }
    return () => {
      if (timer) clearTimeout(timer);
      watcher?.close();
    };
  }
}
