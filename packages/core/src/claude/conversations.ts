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
 * Which config dir each CLI conversation of one agent was made under (0600,
 * local): a conversation lives in that dir only, so it is never resumed under another.
 */
export class Conversations {
  constructor(private readonly path: string) {}

  private async read(): Promise<Record<string, string>> {
    const parsed = stored.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success ? parsed.data : {};
  }

  /** The config dir `id` was made under; undefined when the node never saw it end a turn. */
  async configDirOf(id: string): Promise<string | undefined> {
    const all = await this.read();
    return Object.hasOwn(all, id) ? all[id] : undefined;
  }

  async remember(id: string, configDir: string): Promise<void> {
    if (!cliToken.safeParse(id).success) return;
    const all = await this.read();
    delete all[id];
    all[id] = configDir;
    const kept = Object.entries(all).slice(-KEPT);
    await writePrivateFile(this.path, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
  }
}
