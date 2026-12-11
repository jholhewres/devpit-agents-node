import { expect, test } from "bun:test";
import { type Connection, forwardThrough, McpServer } from "@devpit/node-core";

test("item10-h1: each made-up tool name gets its own refusal log line", async () => {
  let refusals = 0;
  const log = (message: string) => {
    if (message.includes("refused")) refusals++;
  };
  const offline = { online: false } as unknown as Connection;
  const mcp = new McpServer({
    forward: forwardThrough(offline),
    version: "0.1.0",
    logger: { debug: log, info: log, warn: log, error: log },
  });
  mcp.start();
  try {
    const token = mcp.grant({ category: "normal", accountId: "acc1", agentId: "ag1" });
    for (let i = 0; i < 50; i++) {
      await fetch(mcp.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: i,
          method: "tools/call",
          params: { name: `made_up_${i}`, arguments: {} },
        }),
      });
    }
  } finally {
    mcp.stop();
  }
  expect(
    refusals,
    "devflow-hole item10-h1: one refusal log line per caller-chosen tool name",
  ).toBeLessThanOrEqual(2);
});
