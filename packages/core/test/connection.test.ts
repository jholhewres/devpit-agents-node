import { afterEach, describe, expect, test } from "bun:test";
import { Connection, type ConnectionState, type Logger } from "@devpit/node-core";
import { type CloudToNode, PROTOCOL_VERSION } from "@devpit/protocol";
import { FakeCloud, sleep, until } from "./fake-cloud.ts";

const TOKEN = "tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2";
const lines: string[] = [];
const logger: Logger = {
  debug: (m, f) => lines.push(`${m} ${JSON.stringify(f ?? {})}`),
  info: (m, f) => lines.push(`${m} ${JSON.stringify(f ?? {})}`),
  warn: (m, f) => lines.push(`${m} ${JSON.stringify(f ?? {})}`),
  error: (m, f) => lines.push(`${m} ${JSON.stringify(f ?? {})}`),
};

let cloud: FakeCloud | undefined;
let conn: Connection | undefined;
afterEach(() => {
  conn?.stop();
  cloud?.stop();
  lines.length = 0;
});

function connect(c: FakeCloud, onMessage: (m: CloudToNode) => void = () => {}) {
  const states: ConnectionState[] = [];
  conn = new Connection({
    url: c.url,
    token: TOKEN,
    hello: () => ({
      protocol: PROTOCOL_VERSION,
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: ["claude", "tmux"],
    }),
    onMessage,
    onState: (s) => states.push(s),
    logger,
    backoff: { baseMs: 20, maxMs: 100 },
  });
  conn.start();
  return states;
}

describe("connection", () => {
  test("hello/welcome exchange with the token in the upgrade header", async () => {
    cloud = new FakeCloud();
    const states = connect(cloud);
    const hello = await cloud.waitFor("hello");
    await until(() => conn?.online === true);
    expect(hello).toMatchObject({
      v: 1,
      protocol: "1.0",
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: ["claude", "tmux"],
    });
    expect(cloud.authorizations).toEqual([`Bearer ${TOKEN}`]);
    expect(states.at(-1)).toEqual({ kind: "online", nodeId: "n1", accountId: "acc1" });
  });

  test("after the cloud drops, the node reconnects and flushes the queue in order", async () => {
    cloud = new FakeCloud();
    connect(cloud);
    await until(() => conn?.online === true);
    cloud.dropAll();
    await until(() => conn?.online === false);
    for (const seq of [0, 1, 2]) {
      conn?.send({
        v: 1,
        type: "turn.event",
        turnId: "t1",
        seq,
        event: { kind: "text", text: `m${seq}` },
      });
    }
    await until(() => cloud?.connections === 2 && conn?.online === true);
    await until(() => (cloud?.messages("turn.event").length ?? 0) === 3);
    expect(cloud.messages("turn.event").map((m) => m.seq)).toEqual([0, 1, 2]);
    const second = cloud.received.filter((r) => r.socket === 2).map((r) => r.message.type);
    expect(second).toEqual(["hello", "turn.event", "turn.event", "turn.event"]);
  });

  for (const reason of ["invalid_token", "revoked", "outdated", "replaced"] as const) {
    test(`refused ${reason} stops reconnecting and shows in the state`, async () => {
      cloud = new FakeCloud({
        onHello: (hello) => ({
          v: 1,
          type: "refused",
          ...(hello.id ? { re: hello.id } : {}),
          reason,
        }),
      });
      const states = connect(cloud);
      await until(() => conn?.current.kind === "refused");
      await sleep(250);
      expect(cloud.connections).toBe(1);
      expect(states.at(-1)).toEqual({ kind: "refused", reason });
    });
  }

  test("an invalid inbound message is dropped and logged without closing", async () => {
    cloud = new FakeCloud();
    const seen: CloudToNode[] = [];
    connect(cloud, (m) => seen.push(m));
    await until(() => conn?.online === true);
    cloud.sendRaw("{not json");
    cloud.sendRaw('{"v":1,"type":"shell.exec","cmd":"id"}');
    cloud.send({ v: 1, type: "ping", id: "p9" });
    await cloud.waitFor("pong", (m) => m.re === "p9");
    expect(seen).toEqual([]);
    expect(cloud.connections).toBe(1);
    expect(lines.some((l) => l.includes("invalid_json"))).toBe(true);
    expect(lines.some((l) => l.includes("shell.exec"))).toBe(true);
  });

  test("a tool.result answers the request with its id", async () => {
    cloud = new FakeCloud();
    connect(cloud);
    await until(() => conn?.online === true);
    const answer = conn?.request(
      {
        v: 1,
        type: "tool.call",
        process: { category: "assistant", agentId: "a1" },
        tool: "agents_list",
        args: {},
      },
      2000,
    );
    const call = await cloud.waitFor("tool.call");
    cloud.send({
      v: 1,
      type: "tool.result",
      re: call.id,
      ok: true,
      content: [{ type: "text", text: "[]" }],
      data: false,
    });
    expect(await answer).toMatchObject({ type: "tool.result", re: call.id, ok: true });
  });
});

describe("abuse cases", () => {
  test("an oversized or schema-failing message is never dispatched", async () => {
    cloud = new FakeCloud();
    const seen: CloudToNode[] = [];
    connect(cloud, (m) => seen.push(m));
    await until(() => conn?.online === true);
    cloud.sendRaw(
      JSON.stringify({ v: 1, type: "turn.cancel", turnId: "x".repeat(2 * 1024 * 1024) }),
    );
    cloud.sendRaw(JSON.stringify({ v: 1, type: "session.stop", sessionId: "../../etc" }));
    cloud.send({ v: 1, type: "turn.cancel", turnId: "t-ok" });
    await until(() => seen.length === 1);
    expect(seen).toEqual([{ v: 1, type: "turn.cancel", turnId: "t-ok" }]);
    expect(lines.some((l) => l.includes("too_large"))).toBe(true);
  });

  test("the token never appears in logs or in any message", async () => {
    cloud = new FakeCloud({
      onHello: (hello) => ({
        v: 1,
        type: "refused",
        ...(hello.id ? { re: hello.id } : {}),
        reason: "invalid_token",
      }),
    });
    connect(cloud);
    await until(() => conn?.current.kind === "refused");
    expect(lines.join("\n")).not.toContain("SECRET");
    expect(cloud.raw.join("\n")).not.toContain("SECRET");
  });
});
