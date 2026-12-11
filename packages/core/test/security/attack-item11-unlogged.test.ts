import { expect, test } from "bun:test";
import { join } from "node:path";
import { type LogFields, type Logger, McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("item11-unlogged: a refused launch prepared without its own logger leaves no record", async () => {
  const home = await tempHome();
  const lines: string[] = [];
  const write = (message: string, fields?: LogFields) => {
    lines.push(`${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { debug: write, info: write, warn: write, error: write };
  // The node's MCP server has a logger; the caller just did not hand one to prepareMcp.
  const mcp = new McpServer({
    forward: async () => ({ ok: true, content: [] }),
    version: "0.1.0",
    logger,
  });
  mcp.start();
  lines.length = 0;
  try {
    await prepareMcp({
      mcp,
      identity: { category: "technical", accountId: "acc1", agentId: "ag1" },
      secrets: new SecretStore(join(home.home, "secrets.json")),
      nodeId: "n1",
      dir: home.home,
      // The cloud asks for the operator's own CLI servers; the node never allowed it.
      profile: { servers: [], loadCliServers: true },
    }).catch(() => undefined);
    expect(
      lines.some((line) => line.includes("mcp_not_allowed")),
      "devflow-hole item11-unlogged: a refused MCP launch is recorded only if the caller asks",
    ).toBe(true);
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
