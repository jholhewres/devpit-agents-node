import { commandLine, McpCommands, type StdioCommand } from "@devpit/node-core";
import type { Command } from "../context.ts";

const USAGE =
  "Usage: devpit-node mcp <list | allow [--env KEY=VALUE]... -- COMMAND [ARGS...] | remove [--env KEY=VALUE]... -- COMMAND [ARGS...]>";

/** Parses `[--env KEY=VALUE]... -- COMMAND [ARGS...]`; undefined when malformed. */
function parseCommand(args: string[]): StdioCommand | undefined {
  const env: Record<string, string> = {};
  let i = 0;
  while (i < args.length && args[i] !== "--") {
    if (args[i] !== "--env") return undefined;
    const pair = args[i + 1] ?? "";
    const eq = pair.indexOf("=");
    if (eq < 1) return undefined;
    env[pair.slice(0, eq)] = pair.slice(eq + 1);
    i += 2;
  }
  const argv = args.slice(i + 1);
  return i < args.length && argv.length ? { argv, env } : undefined;
}

/** The stdio MCP server commands cloud profiles may run on this node. */
export const mcpCommand: Command = async (args, ctx) => {
  const [action, ...rest] = args;
  const store = new McpCommands(ctx.paths.mcpCommands);
  switch (action) {
    case undefined:
    case "list": {
      const all = await store.list();
      if (!all.length) ctx.out("No stdio MCP commands are allowed on this node.");
      for (const c of all) ctx.out(commandLine(c));
      return 0;
    }
    case "allow": {
      const command = parseCommand(rest);
      if (!command) break;
      await store.allow(command);
      ctx.out(`Allowed: ${commandLine(command)}`);
      return 0;
    }
    case "remove":
    case "rm": {
      const command = parseCommand(rest);
      if (!command) break;
      if (!(await store.remove(command))) {
        ctx.err("That command is not allowed on this node.");
        return 1;
      }
      ctx.out(`Removed: ${commandLine(command)}`);
      return 0;
    }
  }
  ctx.err(USAGE);
  return 2;
};
