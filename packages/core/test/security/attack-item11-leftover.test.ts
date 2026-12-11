import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { mcpProfile } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

const SECRET = "ghp_LEFTOVER_0123456789abcdef";

test("item11-leftover: a dead process's MCP config keeps its resolved secrets on disk", async () => {
  const home = await tempHome();
  const dir = join(home.home, "agents", "ag1");
  const secrets = new SecretStore(join(home.home, "secrets.json"));
  await secrets.set("GITHUB_TOKEN", SECRET, ["https://api.example.com"]);
  const before = new McpServer({
    forward: async () => ({ ok: true, content: [] }),
    version: "0.1.0",
  });
  const after = new McpServer({
    forward: async () => ({ ok: true, content: [] }),
    version: "0.1.0",
  });
  before.start();
  after.start();
  try {
    await prepareMcp({
      mcp: before,
      identity: { category: "normal", accountId: "acc1", agentId: "ag1", turnId: "t1" },
      profile: mcpProfile.parse({
        servers: [
          {
            name: "web",
            transport: "http",
            url: "https://api.example.com/mcp",
            headers: { A: "${secret:GITHUB_TOKEN}" },
          },
        ],
      }),
      secrets,
      nodeId: "n1",
      dir,
    });
    // The node dies mid-turn, so dispose() never runs; the operator then removes the secret.
    before.stop();
    await secrets.remove("GITHUB_TOKEN");
    const next = await prepareMcp({
      mcp: after,
      identity: { category: "normal", accountId: "acc1", agentId: "ag1", turnId: "t2" },
      profile: mcpProfile.parse({ servers: [] }),
      secrets,
      nodeId: "n1",
      dir,
    });
    const stale: string[] = [];
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const path = join(dir, name);
      if (path === next.configPath) continue;
      if ((await readFile(path, "utf8")).includes(SECRET)) stale.push(name);
    }
    await next.dispose();
    expect(
      stale.length,
      "devflow-hole item11-leftover: a removed secret survives in a dead process's MCP config",
    ).toBe(0);
  } finally {
    before.stop();
    after.stop();
    await home.cleanup();
  }
});
