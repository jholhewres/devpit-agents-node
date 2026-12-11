import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { McpProfile } from "@devpit/protocol";
import type { SecretStore } from "../secrets.ts";
import type { McpCommands } from "./commands.ts";
import { buildMcpConfig, McpConfigError, writeMcpConfig } from "./config.ts";
import type { McpServer, ProcessIdentity } from "./server.ts";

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
    const configPath = join(input.dir, "mcp.json");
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
    throw error;
  }
}
