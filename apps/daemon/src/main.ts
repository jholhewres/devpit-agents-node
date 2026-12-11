#!/usr/bin/env bun
import { foldersCommand } from "./commands/folders.ts";
import { pairCommand } from "./commands/pair.ts";
import { type Command, createContext } from "./context.ts";
import { VERSION } from "./version.ts";

const USAGE = `Usage: devpit-node <command> [options]

Commands:
  pair [--cloud URL] [--name NAME] [--force]
                                     Pair this computer with devpit Agents
  folders [list|add PATH|remove PATH]
                                     The folders agents may open
  version                            Print the version
  help                               Show this help

Environment:
  DEVPIT_NODE_HOME    Where the node keeps its state (default ~/.devpit-node)
  DEVPIT_NODE_CLOUD   Cloud URL, when --cloud is not given

A cloud must be named (--cloud, DEVPIT_NODE_CLOUD or config): for a local
devpit Agents server, --cloud ws://127.0.0.1:8787/node.
`;

const COMMANDS: Record<string, Command> = {
  pair: pairCommand,
  folders: foldersCommand,
};

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "--version":
    case "-v":
    case "version":
      console.log(VERSION);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
  }
  const run = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!run) {
    console.error(`Unknown command: ${command}\n\n${USAGE}`);
    return 2;
  }
  try {
    return await run(rest, await createContext());
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
