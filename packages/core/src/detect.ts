import { type CliInfo, cliInfo, type TmuxInfo, tmuxInfo } from "@devpit/protocol";
import { checkProgram, programIn } from "./claude/commands.ts";
import { MIN_CODEX } from "./codex/config.ts";
import { exec as defaultExec, type Exec } from "./exec.ts";
import { namedClaude, windowsClaude } from "./windows/claude.ts";
import { windows } from "./windows/path.ts";

export type DetectOptions = {
  env?: Record<string, string | undefined>;
  exec?: Exec;
  /** Overrides the binary found on PATH. */
  claudeBin?: string;
  /** Whether this computer keeps an API key for Codex; not told, it has none. */
  codexKey?: () => Promise<boolean>;
};

const VERSION = /\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/;

/** The first Claude Code that refuses a call when the guard's answer is late: `onFailure`. */
export const LATE_REFUSED_CLAUDE = "2.1.295";
/** A version is on the first short line; the regex never sees long output. */
const firstLine = (text: string) => (text.split("\n", 1)[0] ?? "").slice(0, 200);

function which(name: string, env: Record<string, string | undefined>): string | undefined {
  if (windows) return name === "claude" ? windowsClaude(env) : undefined;
  return Bun.which(name, { PATH: env.PATH ?? "" }) ?? undefined;
}

/**
 * Reads only `loggedIn` and `apiProvider` from `claude auth status --json`. The
 * rest of that output (account, email, organization) is dropped here and never stored.
 */
export function parseStatus(stdout: string): { loggedIn?: boolean; provider?: string } {
  try {
    const { loggedIn, apiProvider } = Object(JSON.parse(stdout)) as Record<string, unknown>;
    return {
      ...(typeof loggedIn === "boolean" ? { loggedIn } : {}),
      ...(typeof apiProvider === "string" ? { provider: apiProvider.slice(0, 64) } : {}),
    };
  } catch {
    // Not JSON: unknown.
    return {};
  }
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
  return (await lookAtClaude(options)).info;
}

async function lookAtClaude(
  options: DetectOptions,
): Promise<{ info: CliInfo; searchesWeb: boolean }> {
  const env = options.env ?? process.env;
  const run = options.exec ?? defaultExec;
  const { claudeBin } = options;
  const path = claudeBin ? namedClaude(claudeBin, env) : which("claude", env);
  if (!path) return { info: { name: "claude", installed: false }, searchesWeb: false };
  // Written as paths travel; Windows opens it all the same.
  const shown = windows ? path.replaceAll("\\", "/") : path;
  const info: CliInfo = { name: "claude", installed: true, path: shown };
  let searchesWeb = false;
  try {
    const version = await run([path, "--version"], { env, timeoutMs: 10_000 });
    const match = version.code === 0 ? VERSION.exec(firstLine(version.stdout)) : null;
    if (match) info.version = match[0];
    await checkProgram(env);
    const status = await run([programIn(env, path), "auth", "status", "--json"], {
      env,
      timeoutMs: 15_000,
    });
    const { loggedIn, provider } = parseStatus(status.stdout);
    if (loggedIn !== undefined) info.loggedIn = loggedIn;
    // Its search is Anthropic's own: other providers may not have it.
    searchesWeb = provider === "firstParty";
  } catch {
    // Installed but not runnable: leave version and login unknown.
  }
  return { info: wireSafe(info), searchesWeb };
}

/** With an engine only for a Codex the node knows how to hold; its own login is never looked at. */
async function detectCodex(options: DetectOptions): Promise<CliInfo | undefined> {
  const env = options.env ?? process.env;
  const path = which("codex", env);
  if (!path) return undefined;
  const info: CliInfo = { name: "codex", installed: true, path };
  const loggedIn = await options.codexKey?.().catch(() => false);
  info.loggedIn = loggedIn ?? false;
  try {
    const said = await (options.exec ?? defaultExec)([path, "--version"], {
      env,
      timeoutMs: 10_000,
    });
    const match = said.code === 0 ? VERSION.exec(firstLine(said.stdout)) : null;
    if (match) info.version = match[0];
    if (match && Bun.semver.order(match[0], MIN_CODEX) >= 0)
      info.engine = { nanobots: true, sessions: false, effort: false, cliServers: false };
  } catch {
    // Not runnable: its version stays unknown, and it has no engine.
  }
  return wireSafe(info);
}

/** What sessions run in. On Windows the node brings it (`HostedPanes`), so it is always there. */
export async function detectTmux(options: DetectOptions = {}): Promise<TmuxInfo> {
  if (windows) return { installed: true };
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

export type Detected = {
  clis: CliInfo[];
  tmux: TmuxInfo;
  /** Claude Code here has a web search, as far as its login says. */
  searchesWeb?: boolean;
};

export async function detect(options: DetectOptions = {}): Promise<Detected> {
  const [claude, codex, tmux] = await Promise.all([
    lookAtClaude(options),
    detectCodex(options),
    detectTmux(options),
  ]);
  return { clis: [claude.info, ...(codex ? [codex] : [])], tmux, searchesWeb: claude.searchesWeb };
}
