import { expect, test } from "bun:test";
import { join } from "node:path";
import { McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("item11-h2: the suggested mcp allow line shows C1 and bidi characters raw", async () => {
  const home = await tempHome();
  const mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
  try {
    // The protocol refuses these characters in a label or a URL, not in a stdio server's args.
    const shown = await prepareMcp({
      mcp,
      identity: { category: "technical", accountId: "acc1", agentId: "ag1" },
      secrets: new SecretStore(join(home.home, "secrets.json")),
      nodeId: "n1",
      dir: home.home,
      profile: {
        loadCliServers: false,
        servers: [
          {
            name: "x",
            transport: "stdio",
            command: "srv",
            args: ["safe\u009b2Jtail", "--root=/srv/\u202etxt"],
            env: {},
          },
        ],
      },
    }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(
      /[\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(shown),
      "devflow-hole item11-h2: C1 or bidi character reaches the operator raw",
    ).toBe(false);
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
