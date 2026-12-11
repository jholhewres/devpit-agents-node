import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DEVPIT_MCP_NAME, type McpProfile } from "@devpit/protocol";
import type { Logger } from "../logger.ts";
import type { SecretStore } from "../secrets.ts";
import type { McpCommands } from "./commands.ts";
import { buildMcpConfig, McpConfigError, writeMcpConfig } from "./config.ts";
import type { McpServer, ProcessIdentity } from "./server.ts";

const CONFIG_NAME = /^mcp-[0-9a-f-]{36}\.json$/;

/**
 * Deletes the MCP configs in `dir` left by processes that are gone: their
 * token is no longer granted (the node restarted, or a process died before
 * dispose). A live process's config is kept. They hold resolved secrets.
 */
async function removeStaleConfigs(dir: string, mcp: McpServer): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!CONFIG_NAME.test(name)) continue;
    const path = join(dir, name);
    let token = "";
    try {
      // A process in this folder could plant a FIFO, a link or a huge file under
      // this name: only a small regular file is opened, anything else is removed.
      const info = await lstat(path);
      if (!info.isFile() || info.size > 64 * 1024) throw new Error("not a config");
      const config = JSON.parse(await readFile(path, "utf8"));
      token = String(config?.mcpServers?.[DEVPIT_MCP_NAME]?.headers?.Authorization ?? "").replace(
        /^Bearer /,
        "",
      );
    } catch {
      // Unreadable: not a config a live process could be using.
    }
    if (!token || !mcp.identity(token)) await rm(path, { force: true }).catch(() => {});
  }
}

export type PreparedMcp = {
  token: string;
  configPath: string;
  strict: boolean;
  servers: string[];
  /** Revokes the token and deletes the config, which holds resolved secrets. */
  dispose(): Promise<void>;
};

/**
 * Grants a process its token, checks the devpit Agents MCP answers it and
 * writes the process's MCP config (0600) into `dir`. Refuses the launch,
 * revoking the token, when any of it fails.
 */
export async function prepareMcp(input: {
  mcp: McpServer;
  identity: ProcessIdentity;
  profile: McpProfile;
  secrets: SecretStore;
  nodeId: string;
  dir: string;
  token?: string;
  /** The stdio MCP commands allowed on the node; without it, stdio servers are refused. */
  commands?: McpCommands;
  /** Where a refused launch is recorded. */
  logger?: Logger;
}): Promise<PreparedMcp> {
  const token = input.mcp.grant(input.identity, input.token);
  try {
    // Loading the CLI's own servers skips the node's MCP approvals, so the
    // operator must allow it on the node; the profile alone cannot.
    if (input.profile.loadCliServers && !(await input.commands?.cliServersAllowed())) {
      throw new McpConfigError(
        "The MCP profile asks to load the CLI's own MCP servers, which this node does not allow. If you want that, run: devpit-node mcp cli-servers allow",
        "mcp_not_allowed",
      );
    }
    if (!(await input.mcp.check(token))) {
      throw new McpConfigError(
        "The devpit Agents MCP is not reachable; the process was not started.",
        "mcp_unreachable",
      );
    }
    const config = await buildMcpConfig({
      devpitUrl: input.mcp.url,
      token,
      profile: input.profile,
      secrets: input.secrets,
      nodeId: input.nodeId,
      ...(input.commands ? { commands: input.commands } : {}),
    });
    // One file per process: two processes in one folder never share or delete each other's.
    const configPath = join(input.dir, `mcp-${crypto.randomUUID()}.json`);
    await removeStaleConfigs(input.dir, input.mcp);
    await writeMcpConfig(configPath, config);
    return {
      token,
      configPath,
      strict: !input.profile.loadCliServers,
      servers: Object.keys(config.mcpServers),
      dispose: async () => {
        input.mcp.revoke(token);
        await rm(configPath, { force: true });
      },
    };
  } catch (error) {
    input.mcp.revoke(token);
    if (error instanceof McpConfigError) {
      // The message names servers, commands and secret names, never a secret's value.
      input.logger?.warn("refused to start a process: its MCP config", {
        code: error.code,
        why: error.message,
        category: input.identity.category,
        agentId: input.identity.agentId,
        turnId: input.identity.turnId,
        sessionId: input.identity.sessionId,
      });
    }
    throw error;
  }
}
