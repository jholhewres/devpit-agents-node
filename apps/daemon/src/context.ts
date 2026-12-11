import {
  defaultHome,
  loadConfig,
  type NodeConfig,
  type NodePaths,
  nodePaths,
} from "@devpit/node-core";

/** What every command gets: where the node lives, its config and its output streams. */
export type CommandContext = {
  env: Record<string, string | undefined>;
  paths: NodePaths;
  config: NodeConfig;
  out: (line: string) => void;
  err: (line: string) => void;
};

export async function createContext(
  env: Record<string, string | undefined> = process.env,
  out: (line: string) => void = (line) => console.log(line),
  err: (line: string) => void = (line) => console.error(line),
): Promise<CommandContext> {
  const paths = nodePaths(defaultHome(env));
  return { env, paths, config: await loadConfig(paths.config), out, err };
}

export type Command = (args: string[], ctx: CommandContext) => Promise<number>;
