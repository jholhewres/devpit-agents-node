import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cliToken } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** The most conversations kept per agent; the oldest go first. */
const KEPT = 64;
const stored = z.record(z.string(), z.string().max(4096));

/** The config dir a CLI runs with in `env`: its CLAUDE_CONFIG_DIR, else its default under HOME. */
export function claudeConfigDir(env: Record<string, string | undefined>): string {
  const named = env.CLAUDE_CONFIG_DIR;
  return named ? resolve(named) : join(env.HOME || homedir(), ".claude");
}

/**
 * `env` with the CLI run under config dir `dir`. The default one, `~/.claude`,
 * is left unnamed: named, the CLI reads `~/.claude/.claude.json` instead of
 * `~/.claude.json`, and loses the user's MCP servers kept there.
 */
export function underConfigDir(
  env: Record<string, string | undefined>,
  dir: string,
): Record<string, string | undefined> {
  const { CLAUDE_CONFIG_DIR: _, ...rest } = env;
  const named = resolve(dir);
  return named === join(env.HOME || homedir(), ".claude")
    ? rest
    : { ...rest, CLAUDE_CONFIG_DIR: named };
}

/**
 * Which config dir each CLI conversation of one agent was made under (0600,
 * local): a conversation lives in that dir only, so it is never resumed under another.
 */
export class Conversations {
  constructor(private readonly path: string) {}

  /** Throws when the file is there but refused or invalid, so the caller can say so. */
  private async read(): Promise<Record<string, string>> {
    const data = await readJson(this.path);
    if (data === undefined) return {};
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`${this.path} is invalid`);
    return parsed.data;
  }

  /** Every id kept, with the config dir it was made under. */
  all(): Promise<Record<string, string>> {
    return this.read();
  }

  /** The config dir `id` was made under; undefined when the node never reported it. */
  async configDirOf(id: string): Promise<string | undefined> {
    const all = await this.read();
    return Object.hasOwn(all, id) ? all[id] : undefined;
  }

  /** Records ids under `configDir`; an unreadable store is replaced by a new one. */
  async remember(ids: string[], configDir: string): Promise<void> {
    const valid = ids.filter((id) => cliToken.safeParse(id).success);
    if (!valid.length) return;
    const all = await this.read().catch(() => ({}) as Record<string, string>);
    for (const id of valid) {
      delete all[id];
      all[id] = configDir;
    }
    const kept = Object.entries(all).slice(-KEPT);
    await writePrivateFile(this.path, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
  }
}
