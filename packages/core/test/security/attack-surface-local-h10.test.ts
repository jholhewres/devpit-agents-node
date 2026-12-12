import { expect, test } from "bun:test";
import { McpServer, streamLogger, textOutcome } from "@devpit/node-core";

test("surface-local-h10: a refused tool's name puts control characters in the log raw", async () => {
  const lines: string[] = [];
  const mcp = new McpServer({
    forward: async () => textOutcome(""),
    version: "0.1.0",
    logger: streamLogger((line) => lines.push(line)),
  });
  const token = mcp.grant({
    category: "technical",
    accountId: "acc1",
    agentId: "ag1",
    turnId: "tu1",
  });
  await mcp.handle(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "\u009b1A\u009b2K\u202eseen", arguments: {} },
      }),
    }),
    "tcp",
  );
  const raw = lines.filter((line) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line));
  expect(
    raw.length,
    "devflow-hole surface-local-h10: a log line holds raw control characters",
  ).toBe(0);
});
