import { expect, test } from "bun:test";
import { McpServer, textOutcome } from "@devpit/node-core";

test("surface-local-h9: one token holds any number of local tool calls at once", async () => {
  const mcp = new McpServer({ forward: async () => textOutcome(""), version: "0.1.0" });
  let inside = 0;
  const gate = Promise.withResolvers<void>();
  mcp.register("session_screen", async () => {
    inside++;
    await gate.promise;
    return textOutcome("");
  });
  const token = mcp.grant({
    category: "technical",
    accountId: "acc1",
    agentId: "ag1",
    turnId: "tu1",
  });
  const total = 200;
  let answered = 0;
  const calls = Array.from({ length: total }, (_, id) =>
    mcp
      .handle(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            host: "localhost",
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "session_screen", arguments: { sessionId: "s1" } },
          }),
        }),
        "tcp",
      )
      .finally(() => {
        answered++;
      }),
  );
  for (let i = 0; i < 400 && inside + answered < total; i++) await Bun.sleep(5);
  const seen = inside;
  gate.resolve();
  await Promise.allSettled(calls);
  expect(
    seen < total,
    "devflow-hole surface-local-h9: one process held every local tool call at once",
  ).toBe(true);
});
