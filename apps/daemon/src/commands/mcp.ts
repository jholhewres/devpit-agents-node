import {
  commandLine,
  httpOrigin,
  McpCommands,
  runnableCommand,
  type StdioCommand,
} from "@devpit/node-core";
import type { Command } from "../context.ts";
import { commandFor } from "./service.ts";

const USAGE =
  "Usage: devpit-node mcp <list | allow [--env KEY=VALUE]... -- COMMAND [ARGS...] | remove [--env KEY=VALUE]... -- COMMAND [ARGS...] | allow-origin ORIGIN | remove-origin ORIGIN | cli-servers [allow|deny] | cli-skills <allow|deny>>";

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
      for (const origin of await store.origins()) ctx.out(`http origin: ${origin}`);
      if (await store.cliServersAllowed()) ctx.out("Profiles may load the CLI's own MCP servers.");
      return 0;
    }
    case "cli-skills":
    case "cli-servers": {
      const [choice] = rest;
      if (action === "cli-skills") {
        if (choice !== "allow" && choice !== "deny") break;
        await store.setCliSkills(choice === "allow");
      } else if (choice === "allow" || choice === "deny") {
        await store.setCliServers(choice === "allow");
      } else if (choice !== undefined) {
        break;
      }
      const now = await store.cliServersChoice();
      const allowed = now !== "off" && now !== "unchosen";
      ctx.out(
        allowed
          ? `Profiles may load the CLI's own MCP servers on this node${now === "on" ? ", and read the skills of its profile" : `. To have them read its skills too: ${commandFor(ctx.nodeEnv)} mcp cli-skills allow`}.`
          : "Profiles may not load the CLI's own MCP servers on this node.",
      );
      if (allowed)
        ctx.out(
          "A NanoBot's mission may read with them too, with your login: with the tools named as reads, and with those you approve on the web by their exact names. The node cannot tell what such a tool really does.",
        );
      return 0;
    }
    case "allow": {
      const command = parseCommand(rest);
      if (!command) break;
      if (!runnableCommand(command.argv[0] ?? "")) {
        ctx.err("A command is an absolute path or a name on PATH, never a relative path.");
        return 1;
      }
      await store.allow(command);
      ctx.out(`Allowed: ${commandLine(command)}`);
      return 0;
    }
    case "allow-origin": {
      const [origin] = rest;
      if (!origin || rest.length !== 1) break;
      if (!(await store.allowOrigin(origin))) {
        ctx.err("An origin is http(s)://host[:port].");
        return 1;
      }
      ctx.out(`Allowed: ${httpOrigin(origin)}`);
      return 0;
    }
    case "remove-origin":
    case "rm-origin": {
      const [origin] = rest;
      if (!origin || rest.length !== 1) break;
      if (!(await store.removeOrigin(origin))) {
        ctx.err("That origin is not allowed on this node.");
        return 1;
      }
      ctx.out(`Removed: ${httpOrigin(origin)}`);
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
