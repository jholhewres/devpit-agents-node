import { type CliInfo, cliInfo, type TmuxInfo, tmuxInfo } from "@devpit/protocol";
import { exec as defaultExec, type Exec } from "./exec.ts";

export type DetectOptions = {
  env?: Record<string, string | undefined>;
  exec?: Exec;
  /** Overrides the binary found on PATH. */
  claudeBin?: string;
};

const VERSION = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/;

/** A version is on the first short line; the regex never sees long output. */
const firstLine = (text: string) => (text.split("\n", 1)[0] ?? "").slice(0, 200);

function which(name: string, env: Record<string, string | undefined>): string | undefined {
  return Bun.which(name, { PATH: env.PATH ?? "" }) ?? undefined;
}

/**
 * Reads only `loggedIn` from `claude auth status --json`. The rest of that
 * output (account, email, organization) is dropped here and never stored.
 */
export function parseLoggedIn(stdout: string): boolean | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    if (value && typeof value === "object" && "loggedIn" in value) {
      const loggedIn = (value as { loggedIn: unknown }).loggedIn;
      return typeof loggedIn === "boolean" ? loggedIn : undefined;
    }
  } catch {
    // Not JSON: unknown.
  }
  return undefined;
}

/** Keeps only values the wire accepts, so one odd path or version cannot stop settings.state. */
function wireSafe(info: CliInfo): CliInfo {
  if (cliInfo.safeParse(info).success) return info;
  const { path, version, ...rest } = info;
  for (const candidate of [
    { ...rest, path },
    { ...rest, version },
  ]) {
    const parsed = cliInfo.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return rest;
}

export async function detectClaude(options: DetectOptions = {}): Promise<CliInfo> {
  const env = options.env ?? process.env;
  const run = options.exec ?? defaultExec;
  const path = options.claudeBin ?? which("claude", env);
  if (!path) return { name: "claude", installed: false };
  const info: CliInfo = { name: "claude", installed: true, path };
  try {
    const version = await run([path, "--version"], { env, timeoutMs: 10_000 });
    const match = version.code === 0 ? VERSION.exec(firstLine(version.stdout)) : null;
    if (match) info.version = match[0];
    const status = await run([path, "auth", "status", "--json"], { env, timeoutMs: 15_000 });
    const loggedIn = parseLoggedIn(status.stdout);
    if (loggedIn !== undefined) info.loggedIn = loggedIn;
  } catch {
    // Installed but not runnable: leave version and login unknown.
  }
  return wireSafe(info);
}

export async function detectTmux(options: DetectOptions = {}): Promise<TmuxInfo> {
  const env = options.env ?? process.env;
  const run = options.exec ?? defaultExec;
  const path = which("tmux", env);
  if (!path) return { installed: false };
  try {
    const result = await run([path, "-V"], { env, timeoutMs: 5000 });
    const match = result.code === 0 ? VERSION.exec(firstLine(result.stdout)) : null;
    const info: TmuxInfo = match ? { installed: true, version: match[0] } : { installed: true };
    return tmuxInfo.safeParse(info).success ? info : { installed: true };
  } catch {
    return { installed: true };
  }
}

export type Detected = { clis: CliInfo[]; tmux: TmuxInfo };

export async function detect(options: DetectOptions = {}): Promise<Detected> {
  const [claude, tmux] = await Promise.all([detectClaude(options), detectTmux(options)]);
  return { clis: [claude], tmux };
}
