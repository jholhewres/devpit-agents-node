import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AnchoredBackend,
  type DevpitNode,
  forwardThrough,
  InMemoryBackend,
  type Logger,
  McpCommands,
  McpServer,
  Memory,
  SecretStore,
  Sessions,
  Tmux,
  Turns,
  textOutcome,
  tmuxSocketFor,
  writePrivateFile,
} from "@devpit/node-core";
import { selfCommand } from "./commands/service.ts";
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

function anchoredBin(ctx: CommandContext): string | undefined {
  if (ctx.config.anchored) return ctx.config.anchored;
  const onPath = Bun.which("anchored", { PATH: ctx.env.PATH ?? "" });
  if (onPath) return onPath;
  const fallback = join(ctx.env.HOME || homedir(), ".anchored", "bin", "anchored");
  return Bun.file(fallback).size > 0 ? fallback : undefined;
}

/** Starts the devpit MCP, memory and agent turns; returns how to stop them. */
export async function features(
  node: DevpitNode,
  ctx: CommandContext,
  logger: Logger,
): Promise<() => Promise<void>> {
  const credentials = node.credentials;
  // Sessions outlive the node and keep its MCP and hook URLs: a restart reuses the last port.
  const portFile = join(ctx.paths.run, "mcp-port");
  const lastPort = Number.parseInt(await readFile(portFile, "utf8").catch(() => ""), 10);
  const port = ctx.config.mcpPort ?? (lastPort > 1023 && lastPort < 65536 ? lastPort : undefined);
  const mcp = new McpServer({
    forward: forwardThrough(node.connection),
    version: VERSION,
    logger,
    ...(port !== undefined ? { port } : {}),
  });
  const found = anchoredBin(ctx);
  // Anchored keeps scopes apart by git root; without git it would pool them.
  const git = Bun.which("git", { PATH: ctx.env.PATH ?? "" });
  if (!found) logger.warn("Anchored not found: memory lasts only while the node runs");
  else if (!git) logger.warn("git not found: memory lasts only while the node runs");
  const bin = git ? found : undefined;
  const memory = new Memory({
    backend: bin
      ? new AnchoredBackend(bin, join(ctx.paths.memory, "anchored-home"), logger, {
          env: ctx.env,
          personalHome: ctx.env.HOME || homedir(),
        })
      : new InMemoryBackend(),
    dir: ctx.paths.memory,
    logger,
    env: ctx.env,
    gitScopes: bin !== undefined,
  });
  memory.register(mcp);
  registerNodeTools(mcp, node);
  mcp.start();
  if (mcp.port !== port) {
    if (port !== undefined)
      logger.warn("the devpit MCP moved: sessions from before the restart end");
    await writePrivateFile(portFile, String(mcp.port)).catch(() => {});
  }

  const secrets = new SecretStore(ctx.paths.secrets);
  const claudeBin = () =>
    ctx.config.claude ?? node.detection.clis.find((c) => c.name === "claude" && c.installed)?.path;
  const turns = new Turns({
    node,
    mcp,
    secrets,
    agentsDir: ctx.paths.agents,
    runDir: join(ctx.paths.run, "agents"),
    commands: new McpCommands(ctx.paths.mcpCommands),
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin,
    // The turn fences it as data in its input itself.
    memory: (identity, query) => memory.context(identity, query, undefined, false),
    logger,
    env: ctx.env,
  });

  const tmux = new Tmux(tmuxSocketFor(ctx.paths.home), join(ctx.paths.home, "tmux.conf"));
  const sessions = new Sessions({
    node,
    mcp,
    tmux,
    secrets,
    sessionsDir: ctx.paths.sessions,
    accountId: credentials.accountId,
    nodeId: credentials.nodeId,
    claudeBin,
    hookCommand: selfCommand("hook"),
    logger,
    env: ctx.env,
  });
  // Sessions outlive the node: running ones are taken back, vanished ones reported ended.
  await sessions.restore();

  return async () => {
    await sessions.detach();
    turns.stopAll();
    mcp.stop();
    memory.close();
  };
}
