import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_PROFILE } from "@devpit/protocol";
import type { ClaudeLogin } from "../claude/profiles.ts";
import { ProfileUnavailable } from "../engine.ts";

/** Where Claude Code keeps its login apart from all else. Not in its documentation: looked at on each start. */
const LOGIN_DIR = "CLAUDE_SECURESTORAGE_CONFIG_DIR";

/** What a person's process takes from the operator's environment: nothing that opens anything. */
const KEPT =
  /^(?:LANG|LANGUAGE|LC_[A-Z]+|TZ|TERM|COLORTERM|USER|LOGNAME|SHELL|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy)$/;

/** The folders of one person, all inside `dir`. */
export type PersonPlace = {
  dir: string;
  home: string;
  /** Claude Code's config dir: their conversations, and no login. */
  config: string;
  cache: string;
  tmp: string;
  /** Where the turns of each agent run for them. */
  agents: string;
};

/**
 * The one place that says where a person's CLI gets its login from: the team's,
 * made by `claude auth login` in a folder that holds nothing else. The node
 * never reads it (ADR-0004), and never falls back to the operator's own.
 */
export function teamLogin(
  loginDir: string,
  place: PersonPlace,
  env: Record<string, string | undefined>,
  path: string,
): ClaudeLogin {
  const kept = Object.entries(env).filter(([name]) => KEPT.test(name));
  return {
    configDir: place.config,
    env: {
      ...Object.fromEntries(kept),
      PATH: path,
      HOME: place.home,
      TMPDIR: "/tmp",
      HISTFILE: join(place.home, ".shell_history"),
      XDG_CACHE_HOME: place.cache,
      XDG_CONFIG_HOME: join(place.home, ".config"),
      XDG_DATA_HOME: join(place.home, ".local", "share"),
      XDG_STATE_HOME: join(place.home, ".local", "state"),
      CLAUDE_CONFIG_DIR: place.config,
      ANTHROPIC_CONFIG_DIR: join(place.config, "anthropic"),
      [LOGIN_DIR]: loginDir,
    },
  };
}

/** The environment the official login command runs with, so that only its login lands in `loginDir`. */
export async function loginCommandEnv(
  loginDir: string,
  scratch: string,
  env: Record<string, string | undefined>,
): Promise<Record<string, string | undefined>> {
  await mkdir(loginDir, { recursive: true, mode: 0o700 });
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const own = Object.entries(env).filter(([name]) => !/^(?:ANTHROPIC_|CLAUDE)/.test(name));
  return {
    ...Object.fromEntries(own),
    CLAUDE_CONFIG_DIR: scratch,
    ANTHROPIC_CONFIG_DIR: join(scratch, "anthropic"),
    [LOGIN_DIR]: loginDir,
  };
}

/** A team's computer has one login: an agent that asks for another profile alone does not run. */
export function checkProfiles(names: string[] | undefined): void {
  if (names?.length && !names.includes(DEFAULT_PROFILE))
    throw new ProfileUnavailable(
      `A team's computer runs agents with the team's login only, not with ${names.join(", ")}.`,
    );
}
