import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { mcpProfile } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

const SECRET = "ghp_ELSEWHERE_0123456789abcdef";

test("item11-elsewhere: a dead process's config in another agent's folder outlives a restart and secrets rm", async () => {
  const home = await tempHome();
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
      dir: join(home.home, "agents", "ag1"),
    });
    // The node restarts mid-turn, so dispose() never runs; the operator removes the secret;
    // the next process the node prepares belongs to another agent.
    before.stop();
    await secrets.remove("GITHUB_TOKEN");
    const next = await prepareMcp({
      mcp: after,
      identity: { category: "normal", accountId: "acc1", agentId: "ag2", turnId: "t2" },
      profile: mcpProfile.parse({ servers: [] }),
      secrets,
      nodeId: "n1",
      dir: join(home.home, "agents", "ag2"),
      // The node names the folder holding every agent's home.
      root: join(home.home, "agents"),
    });
    await next.dispose();
    const holding: string[] = [];
    for (const name of await readdir(home.home, { recursive: true })) {
      const text = await readFile(join(home.home, name), "utf8").catch(() => "");
      if (text.includes(SECRET)) holding.push(name);
    }
    expect(
      holding.length,
      "devflow-hole item11-elsewhere: a removed secret survives in another folder's dead config",
    ).toBe(0);
  } finally {
    before.stop();
    after.stop();
    await home.cleanup();
  }
});
