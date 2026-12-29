import { existsSync, readdirSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { absolutePath } from "@devpit/protocol";
import { z } from "zod";
import { alone } from "./alone.ts";
import { isRoot, resolveOrWhy, tryCanonical, within } from "./canonical.ts";
import { readJson, writePrivateFile } from "./files.ts";
import { hiddenOn } from "./windows/hidden.ts";
import { windows } from "./windows/path.ts";

export { canonical, tryCanonical, within } from "./canonical.ts";

const MAX_FOLDERS = 256;
/** How often a running node re-reads the file, in case a change event was missed. */
const POLL_MS = 2000;
const NO_FILE = "none";

const stored = z.object({
  folders: z.array(z.string()).max(MAX_FOLDERS),
  /** The person's common folders are open too, with no list of them. */
  automatic: z.boolean().optional(),
  /** Any folder of the computer is open. Kept with `automatic`, which is all an older node reads. */
  free: z.boolean().optional(),
});
type Stored = { folders: string[]; automatic: boolean; free: boolean };

/** What opens besides the folders a person listed: nothing, their common ones, or any of the computer. */
export const FOLDER_MODES = ["list", "auto", "free"] as const;
export type FolderMode = (typeof FOLDER_MODES)[number];

/**
 * In a person's home, where CLIs, browsers and the system keep logins and keys, and what the
 * system or the node starts by itself.
 */
const LOGINS = [
  ...[".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".codex"],
  ...[
    ".mozilla",
    ".thunderbird",
    ".config/gh",
    ".config/gcloud",
    ".config/opencode",
    ".config/op",
    ".config/rclone",
  ],
  ...[".var/app", ".cargo", ".local/share/kwalletd", ".netrc", ".npmrc"],
  ...[".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/anthropic"],
  ...[".config/microsoft-edge", ".local/share/opencode", ".local/share/keyrings", "snap"],
  ...[".config/git", ".config/containers", ".config/sops", ".gemini", ".terraform.d"],
  ...[".config/systemd", ".config/autostart", "Library/LaunchAgents"],
  ...[".local/bin", ".local/share/devpit-node", ".local/share/systemd"],
  ...["Library/Keychains", "Library/Cookies", "Library/Application Support", "AppData"],
];
/** At the top of a disk, what is no folder of files. */
const NOT_FILES = new Set(["proc", "sys", "dev", "run", "lost+found"]);
/** What Claude Code keeps in the folder of an account, whether it is one here or not. */
const ACCOUNT_FILES = [".credentials.json", ".claude.json"];

function accountsUnder(real: string): boolean {
  try {
    return readdirSync(real, { withFileTypes: true }).some(
      (entry) =>
        entry.isDirectory() &&
        ACCOUNT_FILES.some((name) => existsSync(join(real, entry.name, name))),
    );
  } catch {
    return false;
  }
}

/** Whether a folder is, or is in, one that Claude Code keeps an account in. */
function inAccount(real: string, home: string): boolean {
  if (within(real, home) && /^\.claude/i.test(relative(home, real).split(sep)[0] ?? ""))
    return true;
  for (let at = real; at !== home && at !== dirname(at); at = dirname(at))
    if (ACCOUNT_FILES.some((name) => existsSync(join(at, name)))) return true;
  // Nor one that holds such a folder: opened, it opens the account with it.
  return existsSync(real) && accountsUnder(real);
}
/** Whether a folder is one of the system's own views, not of files; disks are mounted under `/run/media`. */
const notFiles = (real: string) =>
  !windows && NOT_FILES.has(real.split("/")[1] ?? "") && !/^\/run\/media\/./.test(real);

/** The folder itself, whatever it is called; undefined when it is not there. */
export const identity = (path: string): string | undefined => {
  try {
    const { dev, ino } = statSync(path, { bigint: true });
    return `${dev}:${ino}`;
  } catch {
    return undefined;
  }
};

/** Whether `parent` is `child` or holds it, also by another spelling: a Mac's disk tells no `A` from `a`. */
function holds(parent: string, child: string): boolean {
  if (within(child, parent)) return true;
  const sought = identity(parent);
  if (sought === undefined) return false;
  for (let at = child; ; at = dirname(at)) {
    if (identity(at) === sought) return true;
    if (at === dirname(at)) return false;
  }
}

/**
 * Whether a resolved folder never opens by itself: it is not inside the person's
 * home, or is under a hidden name there or a folder Windows marks so, or is where
 * programs keep their data (`Library` on a Mac, `AppData` and `scoop` on
 * Windows, `snap` on Linux), or is, holds or is in the node's own folder or one of `profiles`, Claude
 * Code's. `git` lets through what a repository keeps in its `.git`. All given paths
 * are resolved.
 */
export function closed(
  real: string,
  where: {
    home: string;
    nodeHome: string;
    platform: string;
    profiles?: string[];
    git?: boolean;
  },
): boolean {
  const { home, nodeHome, platform, profiles = [] } = where;
  // The home, or what holds it, may be mounted again inside it.
  if (!within(real, home) || holds(real, home)) return true;
  if (platform === "darwin" && within(real, "/System/Volumes")) return true;
  const names = relative(home, real).split(sep);
  // Not the home's own repository: its `.git` is a hidden folder as any other.
  const own = where.git ? names.indexOf(".git", 1) : -1;
  if ((own === -1 ? names : names.slice(0, own)).some((name) => name.startsWith("."))) return true;
  // A Mac's older disks read past these, so one may stand before the dot.
  if (names.some((name) => /\p{Cf}/u.test(name))) return true;
  if (windows && hiddenOn(real, home, where.git)) return true;
  const system = ["AppData"];
  if (platform === "darwin") system.push("Library");
  if (platform === "linux") system.push("snap");
  if (platform === "win32") system.push("scoop");
  return (
    system.some(
      (name) => names[0]?.toLowerCase() === name.toLowerCase() || holds(join(home, name), real),
    ) || [nodeHome, ...profiles].some((own) => holds(own, real) || holds(real, own))
  );
}

export type FolderCheck = { ok: true; path: string } | { ok: false; reason: string };
/** Why a watch reported an error: the file could not be read (the list is now empty), change events are unavailable, or the change callback threw. */
export type WatchErrorKind = "unreadable" | "unwatched" | "callback";
/** What a reload changed: folders granted, revoked, and hand-written entries refused. */
export type AllowListChange = { added: string[]; removed: string[]; refused: string[] };

/** The file changed between our read and our write (another `devpit-node folders`). */
class Conflict extends Error {}

/**
 * The folders this node may open (ADR-0003). Set on the node itself; the cloud
 * cannot change it. Automatic, as with no file, it opens the common folders of
 * the person's home and those listed; free, any of the computer but what holds
 * the node's own folder or a login; otherwise those listed alone, so an empty
 * list opens none. Each listed folder is stored resolved, and checks compare
 * against that stored path, never a fresh resolution of it.
 *
 * Where a session may open is not what it reads unasked: that is
 * `unaskedFolders` (scope.ts), never a whole home.
 */
export class AllowList {
  private folders: string[] = [];
  private open = false;
  private any = false;
  /** The stored entries as last read, to notice a write by another process. */
  private base = "";

  constructor(
    private readonly path: string,
    private readonly nodeHome: string,
    private readonly home: string = homedir(),
    private readonly platform: string = process.platform,
    /** Claude Code's folders on this computer, as they are now: none opens by itself. */
    private readonly profiles: () => string[] = () => [],
  ) {}

  /** Whether the person's common folders are open without being listed. */
  get automatic(): boolean {
    return this.open;
  }

  /** Whether any folder of the computer is open, but the few that never are. */
  get free(): boolean {
    return this.any;
  }

  get mode(): FolderMode {
    return this.any ? "free" : this.open ? "auto" : "list";
  }

  /** Reads the file; returns the entries it refused (written by hand, not by `folders add`). */
  async load(): Promise<string[]> {
    return this.reload(false);
  }

  /**
   * The list as its file has it at this moment, for what cannot be taken back once
   * told: `watch` brings a removal a little later. Throws when the file cannot be read.
   */
  async fresh(): Promise<AllowList> {
    const { path, nodeHome, home, platform, profiles, loaded } = this;
    const list = new AllowList(path, nodeHome, home, platform, profiles);
    await list.reload(loaded !== undefined && loaded !== NO_FILE);
    return list;
  }

  /** `kept`: there was a file, so none is no list of nobody's, but one that is gone. */
  private async reload(kept: boolean): Promise<string[]> {
    // Taken before the read: a write after it is a change `watch` picks up.
    this.loaded = this.fingerprint();
    const now = await this.readStored(kept);
    const entries = now.folders;
    this.base = JSON.stringify(now);
    this.open = now.automatic;
    this.any = now.free;
    // An entry written by hand gets the same refusals as `folders add`, minus existence.
    this.folders = entries.filter((f) => this.refusal(f) === undefined);
    return entries.filter((f) => !this.folders.includes(f));
  }

  private async readStored(kept = false): Promise<Stored> {
    const data = await readJson(this.path);
    if (data === undefined && kept) throw new Error(`The allow-list is gone: ${this.path}`);
    if (data === undefined) return { folders: [], automatic: true, free: false };
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid allow-list at ${this.path}`);
    const { folders, automatic = false, free = false } = parsed.data;
    return { folders, automatic, free: automatic && free };
  }

  /** The folders a person listed. */
  listed(): string[] {
    return [...this.folders];
  }

  /**
   * The folders sessions open in, or inside of: what the web is told. Automatic,
   * the home stands for the common folders in it, and free, so do those at the top
   * of the disk; `check` still refuses the rest.
   */
  list(): string[] {
    const home = this.open ? this.root() : undefined;
    if (!home) return this.listed();
    const roots = [home, ...(this.any ? this.tops(home) : [])];
    return [...roots, ...this.folders.filter((f) => !roots.some((root) => within(f, root)))];
  }

  /** The folders at the top of the home's disk, but the one the home is in. */
  private tops(home: string): string[] {
    const disk = windows ? home.slice(0, 3) : "/";
    try {
      return readdirSync(disk, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !NOT_FILES.has(entry.name))
        .map((entry) => join(disk, entry.name).replaceAll("\\", "/"))
        .filter((path) => !within(home, path) && absolutePath.safeParse(path).success)
        .slice(0, 64);
    } catch {
      return [];
    }
  }

  /** Each folder listed and, automatic, the home: one listed in it may be one that does not open by itself. */
  private opened(): string[] {
    return [...new Set([...this.list(), ...this.folders])];
  }

  /** The home as it really is; none when it is no folder of a person's. */
  private root(): string | undefined {
    const home = tryCanonical(this.home);
    return home && !isRoot(home) && absolutePath.safeParse(home).success ? home : undefined;
  }

  /** The person's home, resolved where it can be. */
  get personHome(): string {
    return tryCanonical(this.home) ?? this.home;
  }

  /** Why an already resolved folder may not be on the list, if it may not. */
  private refusal(real: string): string | undefined {
    if (isRoot(real)) return "The filesystem root cannot be allowed.";
    if (!absolutePath.safeParse(real).success || (!windows && resolve(real) !== real)) {
      return `Not a plain absolute path: ${real}`;
    }
    if (process.platform === "darwin" && within(real, "/System/Volumes")) {
      return "Name the folder as the Finder does, not under /System/Volumes.";
    }
    const home = tryCanonical(this.home) ?? this.home;
    if (real === home || (holds(home, real) && holds(real, home))) {
      return "The home folder itself cannot be allowed; allow a folder inside it.";
    }
    if (holds(real, home)) return "A folder holding the home folder cannot be allowed.";
    const nodeHome = tryCanonical(this.nodeHome) ?? this.nodeHome;
    if (holds(real, nodeHome) || holds(nodeHome, real)) {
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
      await this.save({ ...this.kept(), folders: [...this.folders, check.path] });
      return check;
    });
  }

  async remove(folder: string): Promise<boolean> {
    const target = tryCanonical(folder);
    // By any of its spellings: one left would keep it open.
    const which = identity(target ?? folder);
    return this.retrying(async () => {
      await this.load();
      const next = this.folders.filter(
        (f) =>
          f !== target && f !== resolve(folder) && (which === undefined || identity(f) !== which),
      );
      if (next.length === this.folders.length) return false;
      await this.save({ ...this.kept(), folders: next });
      return true;
    });
  }

  /** Opens the person's common folders, or only those listed; the list stays as it is. */
  async setAutomatic(automatic: boolean): Promise<void> {
    await this.setMode(automatic ? "auto" : "list");
  }

  async setMode(mode: FolderMode): Promise<void> {
    await this.retrying(async () => {
      await this.load();
      const [automatic, free] = [mode !== "list", mode === "free"];
      await this.save({ folders: this.folders, automatic, free });
    });
  }

  private kept(): Stored {
    return { folders: this.folders, automatic: this.open, free: this.any };
  }

  /**
   * Runs a read-change-write while no other process does, and again when one that
   * takes no turn (an older `devpit-node`, an editor) wrote the file in between.
   */
  private async retrying<T>(run: () => Promise<T>): Promise<T> {
    return alone(this.path, async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await run();
        } catch (error) {
          if (!(error instanceof Conflict) || attempt >= 4) throw error;
        }
      }
    });
  }

  private async save(next: Stored): Promise<void> {
    if (JSON.stringify(await this.readStored()) !== this.base) {
      throw new Conflict("The allow-list changed while it was being edited.");
    }
    // A node from before reads the list alone: it opens less, never more.
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.folders = next.folders;
    this.open = next.automatic;
    this.any = next.free;
    this.base = JSON.stringify(next);
  }

  /**
   * Accepts a path only when, symlinks resolved, it is in a listed folder or, when
   * automatic, in a common one. `git` is for a repository's own files, never a session.
   */
  check(path: string, { git = false } = {}): FolderCheck {
    if (typeof path !== "string" || !isAbsolute(path)) {
      return { ok: false, reason: "The path must be absolute." };
    }
    if (path.includes("\0")) return { ok: false, reason: "Invalid path." };
    // The reason names the path as asked, never where its links lead.
    const refused = {
      ok: false as const,
      reason: this.any
        ? `This computer does not open this folder, as it is the whole disk or home, or holds keys or logins, and nobody listed it: ${path}`
        : this.open
          ? `This computer does not open this folder by itself, as it is the home folder, hidden, the system's or outside the home: ${path}`
          : `Not in the node's allow-list: ${path}`,
    };
    const real = tryCanonical(path);
    if (!real) return refused;
    for (const folder of this.folders) {
      if (within(real, folder)) return { ok: true, path: real };
    }
    const home = this.open ? this.root() : undefined;
    if (!home) return refused;
    let own: string[];
    try {
      own = this.profiles().map((folder) => tryCanonical(folder) ?? folder);
    } catch {
      // What must stay closed is not known.
      return refused;
    }
    const nodeHome = tryCanonical(this.nodeHome) ?? this.nodeHome;
    if (this.any) {
      // A session reads and edits its own folder unasked: none has a key or a login inside.
      const kept = [nodeHome, ...own, ...LOGINS.map((name) => join(home, name))];
      const never =
        isRoot(real) ||
        notFiles(real) ||
        holds(real, home) ||
        inAccount(real, home) ||
        kept.some((at) => holds(at, real) || holds(real, at));
      return never || !absolutePath.safeParse(real).success ? refused : { ok: true, path: real };
    }
    return closed(real, { home, nodeHome, platform: this.platform, profiles: own, git })
      ? refused
      : { ok: true, path: real };
  }

  /** Whether a folder is, holds or is in one known to keep keys or logins: listed, it opens with them. */
  keepsLogins(path: string): boolean {
    const real = tryCanonical(path);
    if (!real) return false;
    const home = this.personHome;
    const kept = [...this.profiles(), ...LOGINS.map((name) => join(home, name))];
    return (
      inAccount(real, home) ||
      kept.map((at) => tryCanonical(at) ?? at).some((at) => holds(at, real) || holds(real, at))
    );
  }

  /**
   * Why text of a resolved folder outside a profile is not read for agents, if it is not: it
   * keeps logins or holds the home, or is where agents work, who could have written it.
   */
  refusesText(real: string): string | undefined {
    const home = this.personHome;
    const nodeHome = tryCanonical(this.nodeHome) ?? this.nodeHome;
    if (isRoot(real) || holds(real, home) || holds(real, nodeHome) || holds(nodeHome, real))
      return "Its folder holds more than a skill.";
    try {
      if (this.keepsLogins(real)) return "Its folder keeps logins, or is of an account.";
      const profiles = this.profiles().map((folder) => tryCanonical(folder) ?? folder);
      const where = { home, nodeHome, platform: this.platform, profiles };
      const works =
        this.check(real).ok ||
        this.folders.some((folder) => holds(folder, real) || holds(real, folder)) ||
        (within(real, home) && !closed(real, where));
      return works ? "Its folder is one where agents work." : undefined;
    } catch {
      return "What must stay closed is not known.";
    }
  }

  /** Whether a person listed the folder, or one it is in. */
  chosen(path: string): boolean {
    const real = tryCanonical(path);
    return real !== undefined && this.folders.some((folder) => within(real, folder));
  }

  /** The folder above which git looks for no repository of `folder`, which is allowed. */
  ceiling(folder: string): string {
    const home = this.open ? this.root() : undefined;
    if (home && within(folder, home)) return home;
    if (this.any) return windows ? folder.slice(0, 3) : "/";
    const [highest = folder] = this.folders
      .filter((allowed) => within(folder, allowed))
      .sort((a, b) => a.length - b.length);
    return dirname(highest);
  }

  /**
   * Calls back when the file changes on disk (`devpit-node folders` from
   * another process). Change events are backed by a poll, so a removal always
   * arrives. A file that can no longer be read, or is gone, opens no folder: it
   * fails closed. Only a node that starts with none is automatic.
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
    let gone = false;
    // Reloads run one at a time, so an older read can never land after a newer one.
    let chain: Promise<void> = Promise.resolve();
    const report = (before: string[], refused: string[]) => {
      const after = this.opened();
      onChange({
        added: after.filter((f) => !before.includes(f)),
        removed: before.filter((f) => !after.includes(f)),
        refused,
      });
    };
    const reload = () => {
      chain = chain
        .then(async () => {
          const kept = gone || seen !== NO_FILE;
          seen = this.fingerprint();
          const before = this.opened();
          let refused: string[] = [];
          try {
            refused = await this.reload(kept);
            gone = false;
          } catch (error) {
            gone = kept;
            // Only a failed read empties the list; a failing callback below does not.
            this.folders = [];
            this.open = this.any = false;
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
      return NO_FILE;
    }
  }
}
