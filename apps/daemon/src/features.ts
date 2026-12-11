import {
  type DevpitNode,
  forwardThrough,
  type Logger,
  McpServer,
  textOutcome,
} from "@devpit/node-core";
import type { CommandContext } from "./context.ts";
import { VERSION } from "./version.ts";

/** Starts the devpit MCP; returns how to stop it. */
export async function features(
  node: DevpitNode,
  ctx: CommandContext,
  logger: Logger,
): Promise<() => Promise<void>> {
  const mcp = new McpServer({
    forward: forwardThrough(node.connection),
    version: VERSION,
    logger,
    ...(ctx.config.mcpPort !== undefined ? { port: ctx.config.mcpPort } : {}),
  });
  mcp.register("folders_list", async () => {
    const folders = node.allowList.list();
    return textOutcome(
      folders.length ? folders.join("\n") : "No folders are allowed on this node yet.",
    );
  });
  mcp.start();
  return async () => {
    mcp.stop();
  };
}
