import { WITH_HOOKS } from "./claude/with-hooks.ts";
import { windowsEnv } from "./git-bash.ts";
import { windows } from "./windows/path.ts";

/**
 * Environment a CLI process inherits, minus what would make it think it runs
 * inside another, and with its hooks on.
 */
export function childEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key === "CLAUDECODE" || key === "CLAUDE_CODE_ENTRYPOINT") continue;
    // With it Claude Code trusts any folder without asking.
    if (key === "CLAUDE_CODE_SANDBOXED") continue;
    if (key.startsWith("DEVPIT_NODE_") || key === "DEVPIT_AGENTS_ENV") continue;
    out[key] = value;
  }
  return { ...(windows ? windowsEnv(out) : out), ...WITH_HOOKS };
}
