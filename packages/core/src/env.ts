import { WITH_HOOKS } from "./claude/with-hooks.ts";
import { windowsEnv } from "./git-bash.ts";
import { windows } from "./windows/path.ts";

const LIBRARIES = ["LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"];

/** Looks for libraries in absolute folders only: a relative one is another place in each folder. */
export function fixedLibraries(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out = { ...env };
  for (const name of LIBRARIES) {
    const kept = out[name]?.split(":").filter((dir) => dir.startsWith("/"));
    if (kept?.length) out[name] = kept.join(":");
    else delete out[name];
  }
  return out;
}

/**
 * Environment a CLI process inherits, minus what would make it think it runs
 * inside another, and with its hooks on.
 */
export function childEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(fixedLibraries(env))) {
    if (value === undefined) continue;
    if (key === "CLAUDECODE" || key === "CLAUDE_CODE_ENTRYPOINT") continue;
    // With it Claude Code trusts any folder without asking.
    if (key === "CLAUDE_CODE_SANDBOXED") continue;
    if (key.startsWith("DEVPIT_NODE_") || key === "DEVPIT_AGENTS_ENV") continue;
    out[key] = value;
  }
  return { ...(windows ? windowsEnv(out) : out), ...WITH_HOOKS };
}
