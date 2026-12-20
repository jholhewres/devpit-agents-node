import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { identity } from "../allowlist.ts";
import { alone } from "../alone.ts";
import { tryCanonical } from "../canonical.ts";
import { shellQuote } from "../exec.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { stripControl } from "../sessions/text.ts";
import { slashed, windows } from "../windows/path.ts";
import { repositoryRoots, textOf } from "./project-account.ts";

type Env = Record<string, string | undefined>;

/** Far over what Claude Code's own file takes. */
const MAX_BYTES = 64_000_000;

const stored = z.object({
  /** Where the node itself told Claude Code yes: its mark there is nobody's word. */
  answered: z.array(z.string()),
  /** The folders a person said they trust, on this computer. */
  trusted: z.array(z.string()),
});
type Stored = z.infer<typeof stored>;

/** Each folder from `folder` up to `last`, or to the disk's root. */
function* upFrom(folder: string, last?: string): Generator<string> {
  for (let at = folder; ; at = dirname(at)) {
    yield at;
    if (at === last || at === dirname(at)) return;
  }
}

/**
 * The folders Claude Code marks as trusted, the only thing taken of its file
 * (ADR-0004): nothing else of it is kept, logged or told. What cannot be read,
 * or is not as expected, marks none.
 */
async function marks(env: Env): Promise<(folder: string) => boolean> {
  const dir = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : env.HOME || homedir();
  let projects: unknown;
  try {
    const text = await textOf(join(dir, ".claude.json"), MAX_BYTES);
    projects = (JSON.parse(text ?? "") as { projects?: unknown } | null)?.projects;
  } catch {
    return () => false;
  }
  if (typeof projects !== "object" || projects === null) return () => false;
  const trusted = new Set(
    Object.entries(projects)
      .filter(([, of]) => of?.hasTrustDialogAccepted === true)
      .map(([folder]) => slashed(folder)),
  );
  return (folder) => trusted.has(folder);
}

/** `identity`, of a path kept here: one that is not on a drive of Windows is not looked at. */
const known = (path: string) =>
  windows && !/^[A-Za-z]:[\\/]/.test(path) ? undefined : identity(path);

/** Whether another path is `folder`, by any of its spellings. */
function same(folder: string): (other: string) => boolean {
  const which = identity(folder);
  return (other) => other === folder || (which !== undefined && known(other) === which);
}

/** Whether `main` has the repository at `root` as a worktree of its own. */
async function ownsWorktree(main: string, root: string): Promise<boolean> {
  const kept = join(main, ".git", "worktrees");
  // Never read as it comes: the project chose the place, and a pipe there would never end.
  for (const name of await readdir(kept).catch(() => []))
    if ((await textOf(join(kept, name, "gitdir")))?.trim() === slashed(join(root, ".git")))
      return true;
  return false;
}

/**
 * Whether a person trusts what a project brings to run: its settings, hooks and
 * MCP servers. They said so to Claude Code, or here, on the node only. To open a
 * session elsewhere the node answers Claude Code's question itself, which marks
 * the folder there; it is written down first, so that mark never counts.
 */
export class FolderTrust {
  constructor(
    private readonly path: string,
    private readonly home: string = homedir(),
  ) {}

  /** The folders a person trusted here. */
  async list(): Promise<string[]> {
    return (await this.read()).trusted;
  }

  async add(folder: string): Promise<void> {
    await this.change((kept) => ({
      ...kept,
      trusted: [...new Set([...kept.trusted, folder])],
    }));
  }

  async remove(folder: string): Promise<boolean> {
    if (!(await this.read()).trusted.some(same(folder))) return false;
    await this.distrust(folder);
    return true;
  }

  /** Takes the person's word on a folder back: Claude Code's mark may come from it. */
  async distrust(folder: string): Promise<void> {
    const is = same(folder);
    await this.change((kept) => ({
      answered: [...new Set([...kept.answered, folder])],
      trusted: kept.trusted.filter((f) => !is(f)),
    }));
  }

  /** Whether a person trusted it here, or a folder it is in. */
  async given(folder: string): Promise<boolean> {
    return (await this.said(folder)) === true;
  }

  /** Whether a person trusts `folder`, with the Claude Code that runs with `env`. */
  async has(folder: string, env: Env): Promise<boolean> {
    try {
      // Read before what is written here: a mark made meanwhile is not seen.
      const marked = await marks(env);
      const said = await this.said(folder);
      if (said !== undefined) return said;
      const { root } = await repositoryRoots(folder);
      const home = tryCanonical(this.home) ?? this.home;
      // Never the home nor what holds it: trusted, they would open every project. And
      // none above the project's repository: Claude Code asks for each repository.
      const above = new Set(upFrom(home));
      const last = existsSync(join(root, ".git")) ? root : undefined;
      for (const at of upFrom(folder, last)) {
        if (above.has(at)) return false;
        if (marked(at)) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * Writes down that the node is about to answer for `folder`. Claude Code may mark
   * its repository instead: that counts too, unless it was marked already. Tells the
   * widest folder that may be marked now.
   */
  async answering(folder: string, env: Env): Promise<string> {
    const { root, main } = await repositoryRoots(folder);
    const marked = await marks(env);
    // A mark on the home never counts, and one written here for it would undo all in it.
    const above = new Set(upFrom(tryCanonical(this.home) ?? this.home));
    const more = [root, main].filter((at) => !marked(at) && !above.has(at));
    await this.change((kept) => ({
      ...kept,
      answered: [...new Set([...kept.answered, folder, ...more])],
    }));
    // The project itself says which its main checkout is: told only when that one agrees.
    if (main !== root && more.includes(main) && (await ownsWorktree(main, root))) return main;
    return more.includes(root) ? root : folder;
  }

  /** What is written here of it or of a folder that holds it, a person's word first; undefined when nothing is. */
  private async said(folder: string): Promise<boolean | undefined> {
    const { answered, trusted } = await this.read();
    const up = [...upFrom(folder)];
    if (up.some((at) => trusted.includes(at))) return true;
    if (up.some((at) => answered.includes(at))) return false;
    // By any of its spellings: a Mac's disk tells no `A` from `a`.
    const which = new Set(answered.map(known).filter((id) => id !== undefined));
    return up.some((at) => which.has(identity(at) ?? "")) ? false : undefined;
  }

  private async read(): Promise<Stored> {
    const data = await readJson(this.path);
    return data === undefined ? { answered: [], trusted: [] } : stored.parse(data);
  }

  private async change(to: (kept: Stored) => Stored): Promise<void> {
    await alone(this.path, async () => {
      const next = to(await this.read());
      await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
    });
  }
}

/**
 * Whether the folder, or one above it, names MCP servers of a project. Claude Code
 * 2.1.353 asks about them also when it loads only the person's settings.
 */
export const bringsServers = (folder: string): boolean =>
  [...upFrom(folder)].some((at) => existsSync(join(at, ".mcp.json")));

/** The names of those servers. One the folder's own plugins may bring is any plugin's. */
export function serversOf(folder: string): string[] {
  const named = (path: string, keys: string[]) => {
    try {
      const from = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      return keys.flatMap((key) => Object.keys((from[key] ?? {}) as object));
    } catch {
      return [];
    }
  };
  return [...upFrom(folder)].flatMap((at) => [
    ...named(join(at, ".mcp.json"), ["mcpServers"]),
    ...["settings.json", "settings.local.json"].flatMap((file) =>
      named(join(at, ".claude", file), ["enabledPlugins"]).map(
        (plugin) => `plugin_${plugin.split("@")[0]}`,
      ),
    ),
  ]);
}

/** The folder's trust, its list or its MCP servers changed while its session was opening. */
export class TrustChanged extends Error {
  readonly code = "trust_changed";
  constructor() {
    super("What this folder may load changed while the session was opening. Open it again.");
  }
}

/** What a session that loads only the person's settings says where a project names MCP servers. */
export const NO_SERVERS_NOTICE =
  "devpit: this session loads only your own settings, and this folder or one above it has an .mcp.json: your own MCP servers were not loaded either, as Claude Code cannot leave out only the project's.";

/** What a session says when its project's own was left out. */
export const untrustedNotice = (
  folder: string,
  { tell, noServers }: { tell: boolean; noServers: boolean },
): string =>
  `devpit: nobody said that this folder is trusted, so ${
    tell
      ? "its own settings, hooks and MCP servers were not loaded, and its CLAUDE.md may not be"
      : ""
  }${tell && noServers ? "; nor were " : ""}${
    noServers
      ? `your own MCP servers${tell ? "" : " were not loaded"}, as Claude Code cannot leave out only the project's`
      : ""
  }. To trust it, run on this computer and open the session again: devpit-node config set trusted-folders.add ${shellQuote(folder)}`;

/** What a session says once the node answered Claude Code's question: it holds for the person's own use of it. */
export const answeredNotice = (folder: string, marked: string): string =>
  marked === folder
    ? `Claude Code now takes this folder as trusted: opened here by you, it no longer asks.`
    : `Claude Code now takes the whole repository as trusted (${stripControl(marked)}), not only this folder: opened by you anywhere in it, it no longer asks.`;
