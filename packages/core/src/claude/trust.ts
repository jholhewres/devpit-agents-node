import { existsSync, lstatSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { identity } from "../allowlist.ts";
import { alone } from "../alone.ts";
import { tryCanonical } from "../canonical.ts";
import { shellQuote } from "../exec.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { upFrom } from "../sessions/mcp-reads.ts";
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

/**
 * The folders Claude Code marks as trusted, the only thing taken of its file
 * (ADR-0004): nothing else of it is kept, logged or told. What cannot be read,
 * or is not as expected, marks none.
 */
async function marks(env: Env): Promise<(folder: string) => boolean> {
  return (await marksOf(env)) ?? (() => false);
}

/** The same; undefined when the file is there and cannot be read: what it marks is not known. */
async function marksOf(env: Env): Promise<((folder: string) => boolean) | undefined> {
  const dir = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : env.HOME || homedir();
  const file = join(dir, ".claude.json");
  let projects: unknown;
  try {
    const text = await textOf(file, MAX_BYTES);
    projects = (JSON.parse(text ?? "") as { projects?: unknown } | null)?.projects ?? {};
  } catch {
    return lstatSync(file, { throwIfNoEntry: false }) ? undefined : () => false;
  }
  if (typeof projects !== "object" || projects === null) return undefined;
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

/** Whether the repository kept in `common` has the one at `root` as a worktree of its own. */
async function ownsWorktree(common: string, root: string): Promise<boolean> {
  const kept = join(common, "worktrees");
  // Never read as it comes: the project chose the place, and a pipe there would never end.
  for (const name of await readdir(kept).catch(() => []))
    if ((await textOf(join(kept, name, "gitdir")))?.trim() === slashed(join(root, ".git")))
      return true;
  return false;
}

type Kept = {
  /** Where git keeps the repository: its worktrees share one. */
  common: string;
  /** What Claude Code marks for all of them: what holds a `.git`, or that folder itself. */
  marked: string;
};

/**
 * Where the repository at `root` is kept, when not in its own `.git`: a worktree's, or a
 * submodule's. The project wrote it, so it counts against trust alone, unless that
 * repository names `root` too. Undefined when it is not as git writes it.
 */
async function keptApart(root: string): Promise<Kept | undefined> {
  const told = /^gitdir: (.+?)\s*$/.exec((await textOf(join(root, ".git"))) ?? "")?.[1];
  const dir = told && tryCanonical(resolve(root, told));
  if (!dir) return undefined;
  const shared = (await textOf(join(dir, "commondir")))?.trim();
  const common = shared ? tryCanonical(resolve(dir, shared)) : dir;
  if (!common || !existsSync(join(common, "HEAD"))) return undefined;
  return { common, marked: basename(common) === ".git" ? dirname(common) : common };
}

/**
 * Whether Claude Code run with `env` asks about no folder, or goes by marks elsewhere than
 * in its usual file: as measured on 2.1.358.
 */
async function asksNothing(env: Env): Promise<boolean> {
  if (env.CLAUDE_CODE_SANDBOXED) return true;
  const dir = env.CLAUDE_CONFIG_DIR
    ? resolve(env.CLAUDE_CONFIG_DIR)
    : join(env.HOME || homedir(), ".claude");
  if (lstatSync(join(dir, ".config.json"), { throwIfNoEntry: false })) return true;
  return ((await textOf(join(dir, "settings.json"))) ?? "").includes("CLAUDE_CODE_SANDBOXED");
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
      const { root, main } = await repositoryRoots(folder);
      const home = tryCanonical(this.home) ?? this.home;
      // Never the home nor what holds it: trusted, they would open every project. And
      // none above the project's repository: Claude Code asks for each repository.
      const above = new Set(upFrom(home));
      const last = existsSync(join(root, ".git")) ? root : undefined;
      for (const at of upFrom(folder, last)) {
        if (above.has(at)) break;
        if (marked(at)) return true;
      }
      // A worktree brings what its repository does: Claude Code takes one for the other too.
      const kept = last && lstatSync(join(root, ".git")).isFile() && (await keptApart(root));
      if (!kept || !(await ownsWorktree(kept.common, root))) return false;
      if (main !== root) return await this.has(main, env);
      return (await this.said(kept.marked)) ?? marked(kept.marked);
    } catch {
      return false;
    }
  }

  /**
   * Whether Claude Code is to ask about `folder` itself, as it does in a terminal: only
   * where nothing was answered yet, or it would load the project with no question. Any
   * mark it may go by counts, one on the home too.
   */
  async asks(folder: string, env: Env): Promise<boolean> {
    try {
      const marked = await marksOf(env);
      if (!marked || (await asksNothing(env))) return false;
      const { root, main } = await repositoryRoots(folder);
      const git = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
      const kept = git && !git.isDirectory() ? await keptApart(root) : undefined;
      // Not as git writes it: which mark Claude Code goes by is not known.
      if (git && !git.isDirectory() && !kept) return false;
      const places = [folder, root, main, ...(kept ? [kept.common, kept.marked] : [])];
      return (
        (await this.said(folder)) === undefined &&
        !places.some((at) => [...upFrom(at)].some(marked))
      );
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
    const kept = main === root ? await keptApart(root).catch(() => undefined) : undefined;
    const more = [root, main, ...(kept ? [kept.marked] : [])].filter(
      (at) => !marked(at) && !above.has(at),
    );
    await this.change((all) => ({
      ...all,
      answered: [...new Set([...all.answered, folder, ...more])],
    }));
    // The project itself says which its main checkout is: told only when that one agrees.
    if (main !== root && more.includes(main) && (await ownsWorktree(join(main, ".git"), root)))
      return main;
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
  }. To trust it, say so on this computer, in the devpit Agents app under Access, or run there: devpit-node config set trusted-folders.add ${shellQuote(folder)}`;

/** What a session says once the node answered Claude Code's question: it holds for the person's own use of it. */
export const answeredNotice = (folder: string, marked: string): string =>
  marked === folder
    ? `Claude Code now takes this folder as trusted: opened here by you, it no longer asks.`
    : `Claude Code now takes the whole repository as trusted (${stripControl(marked)}), not only this folder: opened by you anywhere in it, it no longer asks.`;
