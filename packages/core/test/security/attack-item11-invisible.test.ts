import { expect, test } from "bun:test";
import { join } from "node:path";
import { McpServer, prepareMcp, SecretStore } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("item11-invisible: the suggested mcp allow line shows fillers and variation selectors raw", async () => {
  const home = await tempHome();
  const mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
  try {
    // The protocol takes any string in a stdio server's args.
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
            args: ["--root=/srv/a\u3164", "b\u034fc", "d\ufe0fe", "f\u{e0100}g", "h\ufff9i"],
            env: {},
          },
        ],
      },
    }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(
      [...shown].some((ch) => {
        const c = ch.codePointAt(0) ?? 0;
        return (
          [0x034f, 0x115f, 0x1160, 0x3164, 0xffa0].includes(c) ||
          (c >= 0xfe00 && c <= 0xfe0f) ||
          (c >= 0xfff9 && c <= 0xfffb) ||
          (c >= 0xe0100 && c <= 0xe01ef)
        );
      }),
      "devflow-hole item11-invisible: a hidden character reaches the operator raw",
    ).toBe(false);
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
