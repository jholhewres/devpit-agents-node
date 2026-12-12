#!/usr/bin/env bun
import { guardHook, NODE_ENVS, nodeEnv, postHook, runMcpProxy } from "@devpit/node-core";
import { configCommand } from "./commands/config.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { foldersCommand } from "./commands/folders.ts";
import { mcpCommand } from "./commands/mcp.ts";
import { pairCommand, unpairCommand } from "./commands/pair.ts";
import { permissionsCommand } from "./commands/permissions.ts";
import { runCommand } from "./commands/run.ts";
import { screenCommand } from "./commands/screen.ts";
import { secretsCommand } from "./commands/secrets.ts";
import { commandFor, serviceCommand, systemServiceUser } from "./commands/service.ts";
import { settingsCommand } from "./commands/settings.ts";
import { statusCommand } from "./commands/status.ts";
import { terminalCommand } from "./commands/terminal.ts";
import { updateCommand } from "./commands/update.ts";
import { type Command, createContext, takeEnvFlag } from "./context.ts";
import { VERSION } from "./version.ts";

const USAGE = `Usage: devpit-node [--env prod|dev] <command> [options]

Commands:
  pair [--cloud URL] [--name NAME] [--force] [--screen] [--open]
                                     Pair this computer with devpit Agents: shows a
                                     code and a link to approve from any device;
                                     --screen also serves the local page, --open opens it
  unpair                             Revoke this node's token, delete it and the key,
                                     and end its sessions
  screen [--port N] [--open]         A page on 127.0.0.1 with the pairing, this node's
                                     settings and what stays on this computer
  config [show [--json]|set KEY VALUE]
                                     The settings only this computer changes, in one place
  run [--debug]                      Run the node in the foreground
  status [--json]                    Paired, running and connected
  doctor                             Check everything the node needs, with how to fix it
  folders [list|add PATH|remove PATH]
                                     The folders agents may open
  service <install|uninstall|status> Run the node as a service: your own (systemd --user),
                                     or with sudo a server's, under its own account
                                     (--user NAME for an existing one)
  update [--check] [--from DIR|URL] [--force] [--no-rollback]
                                     Install the latest release and restart the service;
                                     goes back by itself when the new one does not come up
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

Environments (--env, before the command): prod, the default, is agents.devpit.app;
dev is a devpit Agents server run locally. Each has its own pairing, keys,
settings, sessions and service, so both can run at once.

Environment variables:
  DEVPIT_AGENTS_ENV   prod or dev, when --env is not given
  DEVPIT_NODE_HOME    Where the node keeps its state (default ~/.devpit-node,
                      or ~/.devpit-node-dev for dev)
  DEVPIT_NODE_CLOUD   Cloud URL, when --cloud is not given

For dev the cloud must be named when pairing: --cloud ws://127.0.0.1:8787/node.
`;

const COMMANDS: Record<string, Command> = {
  pair: pairCommand,
  unpair: unpairCommand,
  screen: screenCommand,
  config: configCommand,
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
  update: updateCommand,
};

/** What would make a node of root's own. */
const ROOTLESS = new Set(["run", "pair", "screen"]);

export async function main(args: string[]): Promise<number> {
  const { argv, env } = takeEnvFlag(args);
  if (env !== undefined && !nodeEnv(env)) {
    console.error(`Unknown environment: use --env ${NODE_ENVS.join(" or --env ")}`);
    return 2;
  }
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
    const ctx = await createContext(process.env, undefined, undefined, env);
    // Root's own home holds no node where a system service runs as another account.
    const owner = process.getuid?.() === 0 ? systemServiceUser(ctx.nodeEnv) : undefined;
    if (owner && command !== "service" && command !== "update") {
      const line = `${commandFor(ctx.nodeEnv)} ${argv.join(" ")}`;
      ctx.err(`This computer's node runs as ${owner}. Run: sudo -iu ${owner} ${line}`);
      return 1;
    }
    // Agents would run as root too: never, whatever is installed (ADR-0003).
    if (process.getuid?.() === 0 && ROOTLESS.has(command)) {
      ctx.err(
        "The node does not run as root. Install its service (devpit-node service install), or use an account of its own.",
      );
      return 1;
    }
    return await run(rest, ctx);
  } catch (error) {
    console.error((error as Error).message);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
