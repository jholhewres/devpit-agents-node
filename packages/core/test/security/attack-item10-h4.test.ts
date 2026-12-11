import { expect, test } from "bun:test";
import { Connection, forwardThrough } from "@devpit/node-core";
import { encodeCloudToNode } from "@devpit/protocol";
import { until } from "../fake-cloud.ts";

class FakeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string) {
    this.sent.push(data);
  }
  // A peer gone silent: CLOSING now, onclose only once the close handshake ends.
  close() {
    if (this.readyState < 2) this.readyState = 2;
  }
  welcome() {
    this.readyState = 1;
    this.onopen?.();
    this.onmessage?.({
      data: encodeCloudToNode({
        v: 1,
        type: "welcome",
        nodeId: "n1",
        accountId: "acc1",
        heartbeatSec: 30,
      }),
    });
  }
}

test("item10-h4: tool calls made while the socket is closing are queued, not refused", async () => {
  const sockets: FakeSocket[] = [];
  const conn = new Connection({
    url: "ws://127.0.0.1:1/node",
    token: "t".repeat(43),
    hello: () => ({
      protocol: "1.0",
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: [],
    }),
    onMessage: () => {},
    backoff: { baseMs: 1, maxMs: 1 },
    deadAfterMs: 20,
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  conn.start();
  sockets[0]?.welcome();
  // The cloud goes silent: the dead timer closes the socket, which stays CLOSING.
  await until(() => sockets[0]?.readyState === 2);
  const forward = forwardThrough(conn);
  const identity = { category: "technical" as const, accountId: "acc1", agentId: "ag1" };
  const calls = Array.from({ length: 5 }, () =>
    forward(
      { identity, tool: "report_up", args: { status: "done", summary: "x".repeat(1000) } },
      60_000,
    ),
  );
  sockets[0]?.onclose?.({ code: 1006 });
  await until(() => sockets.length === 2);
  sockets[1]?.welcome();
  const flushed = (sockets[1]?.sent ?? []).filter(
    (data) => (JSON.parse(data) as { type: string }).type === "tool.call",
  ).length;
  conn.stop();
  await Promise.allSettled(calls);
  expect(flushed, "devflow-hole item10-h4: tool.call queued while the socket was closing").toBe(0);
});
