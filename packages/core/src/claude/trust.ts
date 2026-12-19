import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { alone } from "../alone.ts";
import { tryCanonical } from "../canonical.ts";
import { shellQuote } from "../exec.ts";
import { readJson, writePrivateFile } from "../files.ts";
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
      .map(([folder]) => folder),
  );
  return (folder) => trusted.has(folder);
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
    let was = false;
    await this.change((kept) => {
      was = kept.trusted.includes(folder);
      return { ...kept, trusted: kept.trusted.filter((f) => f !== folder) };
    });
    return was;
  }

  /** Whether a person trusted it here, or a folder it is in. */
  async given(folder: string): Promise<boolean> {
    return (await this.said(folder)) === true;
  }

  /** Whether a person trusts `folder`, with the Claude Code that runs with `env`. */
  async has(folder: string, env: Env): Promise<boolean> {
    try {
      const said = await this.said(folder);
      if (said !== undefined) return said;
      const { root } = await repositoryRoots(folder);
      const marked = await marks(env);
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
   * its repository instead: that counts too, unless it was marked already.
   */
  async answering(folder: string, env: Env): Promise<void> {
    const { root, main } = await repositoryRoots(folder);
    const marked = await marks(env);
    const more = [root, main].filter((at) => !marked(at));
    await this.change((kept) => ({
      ...kept,
      answered: [...new Set([...kept.answered, folder, ...more])],
    }));
  }

  /** What is written here of the nearest folder that holds it; undefined when nothing is. */
  private async said(folder: string): Promise<boolean | undefined> {
    const { answered, trusted } = await this.read();
    for (const at of upFrom(folder)) {
      if (trusted.includes(at)) return true;
      if (answered.includes(at)) return false;
    }
    return undefined;
  }

  private async read(): Promise<Stored> {
    const data = await readJson(this.path);
    return data === undefined ? { answered: [], trusted: [] } : stored.parse(data);
  }

  private async change(to: (kept: Stored) => Stored): Promise<void> {
    await alone(this.path, async () =>
      writePrivateFile(this.path, `${JSON.stringify(to(await this.read()), null, 2)}\n`),
    );
  }
}

/**
 * Whether the folder, or one above it, names MCP servers of a project. Claude Code
 * 2.1.353 asks about them also when it loads only the person's settings.
 */
export const bringsServers = (folder: string): boolean =>
  [...upFrom(folder)].some((at) => existsSync(join(at, ".mcp.json")));

/** What a session says when its project's own was left out. */
export const untrustedNotice = (folder: string, noServers: boolean): string =>
  `devpit: nobody said that this folder is trusted, so its own settings, hooks, MCP servers and CLAUDE.md were not loaded${
    noServers ? ", nor your own MCP servers, as Claude Code cannot leave out only the project's" : ""
  }. To trust it, run on this computer and open the session again: devpit-node config set trusted-folders.add ${shellQuote(folder)} — Claude Code, opened here by you, no longer asks about this folder.`;
