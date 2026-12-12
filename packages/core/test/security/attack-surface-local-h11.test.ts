import { expect, test } from "bun:test";
import { McpServer, streamLogger, textOutcome } from "@devpit/node-core";

test("surface-local-h11: a session's hook refused over TCP leaves no record", async () => {
  const lines: string[] = [];
  const mcp = new McpServer({
    forward: async () => textOutcome(""),
    version: "0.1.0",
    logger: streamLogger((line) => lines.push(line)),
  });
  const token = mcp.grant({
    category: "session",
    accountId: "acc1",
    agentId: "ag1",
    sessionId: "s1",
  });
  const answer = await mcp.handle(
    new Request("http://localhost/hooks/s1/PermissionRequest", {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: "{}",
    }),
    "tcp",
  );
  if (answer.ok) throw new Error("setup: the hook was taken over TCP");
  expect(
    lines.length,
    "devflow-hole surface-local-h11: a hook refused over TCP left no record",
  ).toBeGreaterThan(0);
});
