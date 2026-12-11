import { expect, test } from "bun:test";
import { type Connection, forwardThrough, McpServer } from "@devpit/node-core";
import type { CloudToNode } from "@devpit/protocol";

test("item10-h5: one token keeps any number of forwarded calls in flight at once", async () => {
  let inFlight = 0;
  let peak = 0;
  const release: (() => void)[] = [];
  const stub = {
    online: true,
    request: () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      return new Promise<CloudToNode>((resolve) =>
        release.push(() => {
          inFlight--;
          resolve({
            v: 1,
            type: "tool.result",
            re: "n1",
            ok: true,
            content: [],
            data: false,
          } as CloudToNode);
        }),
      );
    },
  } as unknown as Connection;
  const mcp = new McpServer({ forward: forwardThrough(stub), version: "0.1.0" });
  mcp.start();
  const token = mcp.grant({ category: "technical", accountId: "acc1", agentId: "ag1" });
  const total = 40;
  let answered = 0;
  const calls = Array.from({ length: total }, (_, i) =>
    fetch(mcp.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: i,
        method: "tools/call",
        params: { name: "report_up", arguments: { status: "done", summary: "x" } },
      }),
    })
      .then((response) => response.json())
      .finally(() => {
        answered++;
      }),
  );
  for (let i = 0; i < 200 && release.length + answered < total; i++) await Bun.sleep(5);
  const seen = peak;
  for (let i = 0; i < 2000 && answered < total; i++) {
    for (const done of release.splice(0)) done();
    await Bun.sleep(5);
  }
  await Promise.allSettled(calls);
  mcp.stop();
  expect(
    seen,
    "devflow-hole item10-h5: one process held every forwarded call in flight at once",
  ).toBeLessThan(total);
});
