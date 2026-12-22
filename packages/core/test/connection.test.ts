import { afterEach, describe, expect, test } from "bun:test";
import { Connection, type ConnectionState, type Logger } from "@devpit/node-core";
import { type CloudToNode, encodeCloudToNode, PROTOCOL_VERSION } from "@devpit/protocol";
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

function connect(
  c: FakeCloud,
  onMessage: (m: CloudToNode) => void = () => {},
  extra: Partial<ConstructorParameters<typeof Connection>[0]> = {},
) {
  const states: ConnectionState[] = [];
  conn = new Connection({
    ...extra,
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
      protocol: PROTOCOL_VERSION,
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

describe("queue and timers", () => {
  const welcome = (re?: string): CloudToNode => ({
    v: 1,
    type: "welcome",
    ...(re ? { re } : {}),
    nodeId: "n1",
    accountId: "acc1",
    heartbeatSec: 30,
  });
  const event = (seq: number) => ({
    v: 1 as const,
    type: "turn.event" as const,
    turnId: "t1",
    seq,
    event: { kind: "text_delta" as const, text: `m${seq}` },
  });
  const delivered = () =>
    (cloud?.received ?? [])
      .map((r) => r.message)
      .filter((m) => m.type === "turn.event")
      .map((m) => (m.type === "turn.event" ? m.seq : -1));

  test("past the queue limit the oldest messages are dropped, the rest flush in order", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h) => {
        hello = h.id;
        return undefined;
      },
    });
    connect(cloud, () => {}, { queueLimit: 2 });
    await until(() => hello !== undefined);
    for (const seq of [0, 1, 2]) conn?.send(event(seq));
    cloud.send(welcome(hello));
    await until(() => delivered().length === 2);
    expect(delivered()).toEqual([1, 2]);
  });

  test("what is sent now or not at all is not kept for the next connection", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h) => {
        hello = h.id;
        return undefined;
      },
    });
    connect(cloud);
    expect(conn?.sendNow(event(0))).toBe(false);
    await until(() => hello !== undefined);
    expect(conn?.sendNow(event(1))).toBe(false);
    cloud.send(welcome(hello));
    await until(() => conn?.online === true);
    expect(conn?.sendNow(event(2))).toBe(true);
    conn?.send(event(3));
    await until(() => delivered().length === 2);
    expect(delivered()).toEqual([2, 3]);
  });

  test("the offline queue is also bounded by size", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h) => {
        hello = h.id;
        return undefined;
      },
    });
    connect(cloud, () => {}, { queueBytes: 300 });
    await until(() => hello !== undefined);
    for (const seq of [0, 1, 2, 3, 4]) conn?.send(event(seq));
    cloud.send(welcome(hello));
    await until(() => delivered().length > 0);
    await sleep(50);
    // Each encoded event is about 90 characters: the newest that fit in 300 survive.
    expect(delivered()).toEqual([2, 3, 4]);
  });

  test("a request that timed out while offline is not sent after the welcome", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h) => {
        hello = h.id;
        return undefined;
      },
    });
    connect(cloud);
    await until(() => hello !== undefined);
    const call = {
      v: 1 as const,
      type: "tool.call" as const,
      process: { category: "assistant" as const, agentId: "a1" },
      tool: "agents_list",
      args: {},
    };
    await expect(conn?.request(call, 20)).rejects.toThrow("timeout");
    cloud.send(welcome(hello));
    conn?.send(event(0));
    await until(() => delivered().length === 1);
    expect(cloud.received.some((r) => r.message.type === "tool.call")).toBe(false);
  });

  test("a refused node connects again when started again", async () => {
    let refuse = true;
    cloud = new FakeCloud({
      onHello: (h) =>
        refuse
          ? { v: 1, type: "refused", ...(h.id ? { re: h.id } : {}), reason: "revoked" }
          : welcome(h.id),
    });
    connect(cloud);
    await until(() => conn?.current.kind === "refused");
    refuse = false;
    conn?.start();
    await until(() => conn?.online === true);
    expect(cloud.connections).toBe(2);
  });

  test("a welcomed connection that goes silent past its deadline is dropped and dialled again", async () => {
    cloud = new FakeCloud();
    connect(cloud, () => {}, { deadAfterMs: 150 });
    await until(() => conn?.online === true);
    await until(() => cloud !== undefined && cloud.connections >= 2, 2000);
    await until(() => conn?.online === true);
  });

  test("the backlog is flushed before anything the welcome callbacks send", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h) => {
        hello = h.id;
        return undefined;
      },
    });
    connect(cloud, () => {}, { onOnline: () => conn?.send(event(9)) });
    await until(() => hello !== undefined);
    conn?.send(event(0));
    cloud.send(welcome(hello));
    await until(() => delivered().length === 2);
    expect(delivered()).toEqual([0, 9]);
  });

  test("a backlog goes out in slices, in order, with what is said meanwhile after it", async () => {
    cloud = new FakeCloud();
    connect(cloud);
    const say = (i: number) =>
      conn?.send({
        v: 1,
        type: "turn.event",
        turnId: "t1",
        seq: i,
        event: { kind: "text_delta", text: "x" },
      });
    for (let i = 0; i < 100; i++) say(i);
    await until(() => conn?.online === true);
    say(100);
    await sleep(30);
    const seqs = () => cloud?.messages("turn.event").map((m) => m.seq) ?? [];
    // The cloud drops a connection that has 64 waiting.
    expect(seqs()).toHaveLength(32);
    await until(() => seqs().length === 101);
    expect(seqs()).toEqual(Array.from({ length: 101 }, (_, i) => i));
    // Stopped with some still waiting: they go out with it.
    for (let i = 101; i < 141; i++) say(i);
    conn?.stop();
    await until(() => seqs().length === 141);
  });

  test("one message larger than the whole queue is dropped alone", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h) => {
        hello = h.id;
        return undefined;
      },
    });
    connect(cloud, () => {}, { queueBytes: 400 });
    await until(() => hello !== undefined);
    conn?.send(event(0));
    conn?.send({ ...event(1), event: { kind: "text_delta", text: "x".repeat(1000) } });
    cloud.send(welcome(hello));
    await until(() => delivered().length === 1);
    await sleep(30);
    expect(delivered()).toEqual([0]);
  });

  test("traffic after welcome keeps the connection alive past its deadline", async () => {
    cloud = new FakeCloud();
    connect(cloud, () => {}, { deadAfterMs: 150 });
    await until(() => conn?.online === true);
    for (let i = 0; i < 10; i++) {
      cloud.send({ v: 1, type: "ping", id: `k${i}` });
      await sleep(50);
    }
    expect(cloud.connections).toBe(1);
  });

  test("a message over the wire limit is dropped while online, and such a request fails at once", async () => {
    cloud = new FakeCloud();
    connect(cloud);
    await until(() => conn?.online === true);
    // 600 k characters, 1.2 MB in UTF-8: over the limit only when counted in bytes.
    const big = {
      ...event(1),
      event: {
        kind: "tool_use" as const,
        toolUseId: "tu1",
        name: "Write",
        input: { content: "é".repeat(600_000) },
      },
    };
    expect(conn?.send(big)).toBe(false);
    expect(conn?.send(event(2))).toBe(true);
    await until(() => delivered().length === 1);
    expect(delivered()).toEqual([2]);
    const started = Date.now();
    await expect(
      conn?.request(
        {
          v: 1,
          type: "tool.call",
          process: { category: "assistant", agentId: "a1" },
          tool: "agents_list",
          args: { pad: "x".repeat(1_100_000) },
        },
        5000,
      ),
    ).rejects.toThrow("too_large");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("stop() rejects pending requests, and they are not sent after the next start()", async () => {
    let hello: string | undefined;
    cloud = new FakeCloud({
      onHello: (h, c) => {
        if (c.connections === 1) {
          hello = h.id;
          return undefined;
        }
        return welcome(h.id);
      },
    });
    connect(cloud);
    await until(() => hello !== undefined);
    const answer = conn?.request(
      {
        v: 1,
        type: "tool.call",
        process: { category: "assistant", agentId: "a1" },
        tool: "agents_list",
        args: {},
      },
      5000,
    );
    conn?.stop();
    await expect(answer).rejects.toThrow("connection stopped");
    conn?.start();
    await until(() => conn?.online === true);
    conn?.send(event(0));
    await until(() => delivered().length === 1);
    expect(cloud.received.some((r) => r.message.type === "tool.call")).toBe(false);
  });

  test("a ping before the welcome does not stretch the welcome deadline", async () => {
    cloud = new FakeCloud({
      onHello: (_h, c) => {
        setTimeout(() => c.send({ v: 1, type: "ping", id: "p1" }), 10);
        return undefined;
      },
    });
    connect(cloud, () => {}, { welcomeTimeoutMs: 150 });
    await cloud.waitFor("pong");
    // The node gives up on the silent cloud at its welcome deadline and dials again.
    await until(() => cloud !== undefined && cloud.connections >= 2, 2000);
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

test("nothing sent behind a refusal is taken, not even a welcome", () => {
  const heard: string[] = [];
  const socket = { readyState: 1, send() {}, close() {} } as unknown as WebSocket;
  const connection = new Connection({
    url: "ws://127.0.0.1:1/node",
    token: "t",
    hello: () => ({
      protocol: PROTOCOL_VERSION,
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: [],
    }),
    onMessage: (message) => heard.push(message.type),
    createSocket: () => socket,
  });
  connection.start();
  const say = (message: CloudToNode) =>
    socket.onmessage?.({ data: encodeCloudToNode(message) } as MessageEvent);
  const welcome = {
    v: 1,
    type: "welcome",
    nodeId: "n1",
    accountId: "a1",
    heartbeatSec: 30,
  } as const;
  const cancel = { v: 1, type: "turn.cancel", turnId: "t1" } as const;
  say(welcome);
  say(cancel);
  say({ v: 1, type: "refused", reason: "revoked" });
  say(cancel);
  say(welcome);
  expect(heard).toEqual(["turn.cancel"]);
  expect(connection.current).toMatchObject({ kind: "refused", reason: "revoked" });
  connection.stop();
});
