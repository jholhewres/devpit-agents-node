import { resolve } from "node:path";
import {
  ACCOUNT_VAR,
  commandAccounts,
  commandProgram,
  defaultHome,
  fixedLibraries,
  loadConfig,
  loadCredentials,
  NODE_ENVS,
  type NodeConfig,
  type NodeEnv,
  type NodePaths,
  nodeEnv,
  nodePaths,
  PRODUCTION_CLOUD_URL,
  profileEnv,
  underConfigDir,
} from "@devpit/node-core";
import { sayExposed } from "./exposed.ts";

/** What every command gets: where the node lives, its config and its output streams. */
export type CommandContext = {
  env: Record<string, string | undefined>;
  /** Which devpit Agents this node belongs to: `--env`, then DEVPIT_AGENTS_ENV, then prod. */
  nodeEnv: NodeEnv;
  paths: NodePaths;
  config: NodeConfig;
  out: (line: string) => void;
  err: (line: string) => void;
};

/**
 * Takes `--env prod|dev` out of a command line, before or after the command.
 * Elsewhere than first, only those two values are taken: `mcp allow --env
 * NAME=VALUE` names a server's variable, and nothing past `--` is read.
 */
export function takeEnvFlag(argv: string[]): { argv: string[]; env?: string } {
  const end = argv.indexOf("--");
  const last = end === -1 ? argv.length : end;
  for (let i = 0; i < last; i++) {
    const arg = argv[i] ?? "";
    const joined = arg.startsWith("--env=");
    if (arg !== "--env" && !joined) continue;
    const value = joined ? arg.slice("--env=".length) : (argv[i + 1] ?? "");
    if (i > 0 && (argv[0] === "mcp" || value.includes("=")) && !nodeEnv(value)) continue;
    return { argv: [...argv.slice(0, i), ...argv.slice(i + (joined ? 1 : 2))], env: value };
  }
  return { argv };
}

/** Windows calls it `Path`, and a copy of the environment knows it by no other name. */
function withPath(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => [/^path$/i.test(key) ? "PATH" : key, value]),
  );
}

export async function createContext(
  env: Record<string, string | undefined> = process.env,
  out: (line: string) => void = (line) => console.log(line),
  err: (line: string) => void = (line) => console.error(line),
  flag?: string,
): Promise<CommandContext> {
  env = fixedLibraries(process.platform === "win32" ? withPath(env) : env);
  const named = flag ?? (env.DEVPIT_AGENTS_ENV || "prod");
  const which = nodeEnv(named);
  if (!which) throw new Error(`Unknown environment: use --env ${NODE_ENVS.join(" or --env ")}`);
  const paths = nodePaths(defaultHome(env, which));
  // One home named for both: a setting meant for the local test node would reach production's.
  if (which === "dev" && env.DEVPIT_NODE_HOME) {
    const paired = await loadCredentials(paths, sayExposed(err)).catch(() => undefined);
    if (paired?.cloud === PRODUCTION_CLOUD_URL)
      throw new Error(
        `${paths.home} (DEVPIT_NODE_HOME) is production's: give the dev node a home of its own.`,
      );
  }
  const config = await loadConfig(paths.config);
  // Only what is configured says which command opens the default account.
  env = { ...env, [ACCOUNT_VAR]: undefined };
  // The profile chosen on the node wins over the one its service or shell carries.
  const chosen = config.claudeConfigDir || env.CLAUDE_CONFIG_DIR;
  // Made absolute here: a CLI starts in a project's folder, where a relative name is another place.
  const profile = chosen ? resolve(chosen) : undefined;
  const opened = defaultCommand(paths.home, config);
  return {
    // One set to nothing is none: the CLI gets its default, the profile that is checked.
    env: opened
      ? profileEnv(env, opened.dir, opened.program)
      : profile
        ? underConfigDir(env, profile)
        : { ...env, CLAUDE_CONFIG_DIR: undefined },
    nodeEnv: which,
    paths,
    config,
    out,
    err,
  };
}

/** What opens the default account, when that is a command of the person's. */
export function defaultCommand(home: string, config: NodeConfig) {
  const name = config.claudeDefault;
  const accounts = commandAccounts(config);
  const account = name && Object.hasOwn(accounts, name) ? accounts[name] : undefined;
  return name && account
    ? { dir: account.dir, program: commandProgram(home, name, account) }
    : undefined;
}

export type Command = (args: string[], ctx: CommandContext) => Promise<number>;
