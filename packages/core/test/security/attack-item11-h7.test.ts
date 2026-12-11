import { expect, test } from "bun:test";
import { join } from "node:path";
import { McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("item11-h7: two processes prepared in one folder share one mcp.json", async () => {
  const home = await tempHome();
  const mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
  const base = {
    mcp,
    secrets: new SecretStore(join(home.home, "secrets.json")),
    nodeId: "n1",
    dir: join(home.home, "agents", "ag1"),
    profile: { servers: [], loadCliServers: false },
  };
  try {
    const first = await prepareMcp({
      ...base,
      identity: { category: "normal", accountId: "acc1", agentId: "ag1", turnId: "t1" },
    });
    const second = await prepareMcp({
      ...base,
      identity: { category: "technical", accountId: "acc1", agentId: "ag1", turnId: "t2" },
    }).catch(() => undefined);
    await first.dispose();
    const kept = second ? await Bun.file(second.configPath).exists() : true;
    expect(kept, "devflow-hole item11-h7: one process's dispose deleted another's MCP config").toBe(
      true,
    );
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
