import { expect, test } from "bun:test";
import { McpServer, type ProcessIdentity, textOutcome } from "@devpit/node-core";

test("item10-h2: a refused session_start from a second agent leaves no record of who asked", async () => {
  const lines: string[] = [];
  const log = (message: string, fields?: Record<string, unknown>) => {
    lines.push(`${message} ${JSON.stringify(fields ?? {})}`);
  };
  const mcp = new McpServer({
    forward: async () => textOutcome("started"),
    version: "0.1.0",
    logger: { debug: log, info: log, warn: log, error: log },
  });
  mcp.guard("session_start", (args) => `Not in the node's allow-list: ${String(args.folder)}`);
  mcp.start();
  const call = (identity: ProcessIdentity, folder: string) =>
    fetch(mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mcp.grant(identity)}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "session_start", arguments: { folder, brief: "x" } },
      }),
    });
  try {
    await call({ category: "technical", accountId: "acc1", agentId: "ag1" }, "/srv/scratch");
    await call({ category: "technical", accountId: "acc1", agentId: "ag2" }, "/srv/keys");
  } finally {
    mcp.stop();
  }
  expect(
    lines.some((line) => line.includes("ag2")),
    "devflow-hole item10-h2: ag2's refused session_start left no record of the caller",
  ).toBe(true);
});
