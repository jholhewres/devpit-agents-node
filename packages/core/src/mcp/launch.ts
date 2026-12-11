import { join } from "node:path";
import type { McpProfile } from "@devpit/protocol";
import type { SecretStore } from "../secrets.ts";
import { buildMcpConfig, McpConfigError, writeMcpConfig } from "./config.ts";
import type { McpServer, ProcessIdentity } from "./server.ts";

export type PreparedMcp = { token: string; configPath: string; strict: boolean; servers: string[] };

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
}): Promise<PreparedMcp> {
  const token = input.mcp.grant(input.identity, input.token);
  try {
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
    });
    const configPath = join(input.dir, "mcp.json");
    await writeMcpConfig(configPath, config);
    return {
      token,
      configPath,
      strict: !input.profile.loadCliServers,
      servers: Object.keys(config.mcpServers),
    };
  } catch (error) {
    input.mcp.revoke(token);
    throw error;
  }
}
