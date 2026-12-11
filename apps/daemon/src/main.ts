#!/usr/bin/env bun
import { guardHook, postHook, runMcpProxy } from "@devpit/node-core";
import { doctorCommand } from "./commands/doctor.ts";
import { foldersCommand } from "./commands/folders.ts";
import { mcpCommand } from "./commands/mcp.ts";
import { pairCommand } from "./commands/pair.ts";
import { permissionsCommand } from "./commands/permissions.ts";
import { runCommand } from "./commands/run.ts";
import { secretsCommand } from "./commands/secrets.ts";
import { serviceCommand } from "./commands/service.ts";
import { settingsCommand } from "./commands/settings.ts";
import { statusCommand } from "./commands/status.ts";
import { terminalCommand } from "./commands/terminal.ts";
import { type Command, createContext } from "./context.ts";
import { VERSION } from "./version.ts";

const USAGE = `Usage: devpit-node <command> [options]

Commands:
  pair [--cloud URL] [--name NAME] [--force]
                                     Pair this computer with devpit Agents
  run [--debug]                      Run the node in the foreground
  status                             Paired, running and connected
  doctor                             Check tmux, Claude Code and its login
  folders [list|add PATH|remove PATH]
                                     The folders agents may open
  service <install|uninstall>        Run the node as a user service
  secrets [list|set NAME [--for ORIGIN]|allow NAME ORIGIN|remove NAME]
                                     Local secrets for MCP profiles (value on stdin),
                                     sent only to the origins allowed for them
  mcp [list|allow -- CMD ARGS|remove -- CMD ARGS]
                                     stdio MCP commands cloud profiles may run here
  terminal input [allow|deny]        Whether the web may type in live terminals (off by default)
  permissions [show|default LEVEL|ceiling LEVEL]
                                     How far sessions may act without asking: read-only,
                                     ask, default, auto or full (both default until changed)
  permissions assistant-answers [allow|deny]
                                     Whether the Assistant may answer permission prompts
                                     for you (deny by default)
  settings sources [user|all]        Which CLI settings sessions load: the operator's own,
                                     or also the folder's (all, the default)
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
  run: runCommand,
  status: statusCommand,
  doctor: doctorCommand,
  folders: foldersCommand,
  service: serviceCommand,
  secrets: secretsCommand,
  mcp: mcpCommand,
  terminal: terminalCommand,
  settings: settingsCommand,
  permissions: permissionsCommand,
};

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "hook":
      if (rest[0] === "PreToolUse") {
        // The level guard: decides alone, from the call and its own arguments.
        const answer = guardHook(
          rest[1] ?? "",
          rest[2] ?? "",
          await new Response(Bun.stdin.stream()).text().catch(() => ""),
        );
        if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
        return 0;
      }
      // Called by a session's Claude Code hooks; never fails the CLI.
      await postHook(
        process.env,
        rest[0] ?? "",
        await new Response(Bun.stdin.stream()).text().catch(() => ""),
      );
      return 0;
    case "mcp-proxy":
      // A session's stdio MCP server, started by its Claude Code.
      await runMcpProxy(process.env, Bun.stdin.stream(), (line) => {
        process.stdout.write(`${line}\n`);
      });
      return 0;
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
