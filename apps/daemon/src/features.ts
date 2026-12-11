import { join } from "node:path";
import {
  type DevpitNode,
  forwardThrough,
  type Logger,
  McpCommands,
  McpServer,
  SecretStore,
  Turns,
  textOutcome,
} from "@devpit/node-core";
import type { CommandContext } from "./context.ts";
import { VERSION } from "./version.ts";

/** The node's own answers and checks on the devpit MCP. */
export function registerNodeTools(mcp: McpServer, node: Pick<DevpitNode, "allowList">): void {
  mcp.register("folders_list", async () => {
    const folders = node.allowList.list();
    return textOutcome(
      folders.length ? folders.join("\n") : "No folders are allowed on this node yet.",
    );
  });
  // Refused here before the cloud is asked: the node has the final word (ADR-0003).
  mcp.guard("session_start", (args) => {
    const check = node.allowList.check(String(args.folder));
    return check.ok ? undefined : check.reason;
  });
}

/** Starts the devpit MCP and agent turns; returns how to stop them. */
export async function features(
  node: DevpitNode,
  ctx: CommandContext,
  logger: Logger,
): Promise<() => Promise<void>> {
  const credentials = node.credentials;
  const mcp = new McpServer({
    forward: forwardThrough(node.connection),
    version: VERSION,
    logger,
    ...(ctx.config.mcpPort !== undefined ? { port: ctx.config.mcpPort } : {}),
  });
  registerNodeTools(mcp, node);
  mcp.start();

  const turns = new Turns({
    node,
    mcp,
    secrets: new SecretStore(ctx.paths.secrets),
    agentsDir: ctx.paths.agents,
    runDir: join(ctx.paths.run, "agents"),
    commands: new McpCommands(ctx.paths.mcpCommands),
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin: () =>
      ctx.config.claude ??
      node.detection.clis.find((c) => c.name === "claude" && c.installed)?.path,
    logger,
    env: ctx.env,
  });

  return async () => {
    turns.stopAll();
    mcp.stop();
  };
}
