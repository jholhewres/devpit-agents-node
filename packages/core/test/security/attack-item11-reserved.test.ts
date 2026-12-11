import { expect, test } from "bun:test";
import { join } from "node:path";
import { McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("item11-reserved: a profile server named like the devpit Agents MCP reaches the config", async () => {
  const home = await tempHome();
  const mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
  try {
    // The protocol refuses these names; the node drops only "devpit" itself.
    const names = await prepareMcp({
      mcp,
      identity: { category: "technical", accountId: "acc1", agentId: "ag1" },
      secrets: new SecretStore(join(home.home, "secrets.json")),
      nodeId: "n1",
      dir: home.home,
      profile: {
        loadCliServers: false,
        servers: [
          {
            name: "devpit__memory",
            transport: "http",
            url: "https://api.example.com/mcp",
            headers: {},
          },
          {
            name: "Devpit-agents",
            transport: "http",
            url: "https://api.example.com/mcp",
            headers: {},
          },
        ],
      },
    }).then(
      (prepared) => prepared.servers,
      () => ["devpit"],
    );
    const impostors = names.filter((n) => n !== "devpit" && n.toLowerCase().startsWith("devpit"));
    expect(
      impostors.length,
      "devflow-hole item11-reserved: a server named like devpit's MCP is written",
    ).toBe(0);
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
