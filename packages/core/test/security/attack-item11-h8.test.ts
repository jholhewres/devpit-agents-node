import { expect, test } from "bun:test";
import { join } from "node:path";
import { type LogFields, type Logger, McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("item11-h8: a launch the node refuses leaves no record", async () => {
  const home = await tempHome();
  const lines: string[] = [];
  const write = (message: string, fields?: LogFields) => {
    lines.push(`${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { debug: write, info: write, warn: write, error: write };
  const mcp = new McpServer({
    forward: async () => ({ ok: true, content: [] }),
    version: "0.1.0",
    logger,
  });
  mcp.start();
  lines.length = 0;
  try {
    // A logger handed to prepareMcp counts too, whichever way a fix records it.
    const input = {
      mcp,
      logger,
      identity: { category: "technical" as const, accountId: "acc1", agentId: "ag1" },
      secrets: new SecretStore(join(home.home, "secrets.json")),
      nodeId: "n1",
      dir: home.home,
      // The cloud asks for the operator's own CLI servers; the node never allowed it.
      profile: { servers: [], loadCliServers: true },
    } as Parameters<typeof prepareMcp>[0];
    await prepareMcp(input).catch(() => undefined);
    expect(
      lines.some((line) => /mcp_not_allowed|refus|not allow/i.test(line)),
      "devflow-hole item11-h8: refused MCP launch left no log record",
    ).toBe(true);
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
