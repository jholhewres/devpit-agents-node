import { homedir } from "node:os";
import { join, resolve } from "node:path";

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
