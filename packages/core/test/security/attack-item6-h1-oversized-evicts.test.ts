import { afterEach, test } from "bun:test";
import { Connection } from "@devpit/node-core";
import { type CloudToNode, type NodeToCloud, PROTOCOL_VERSION } from "@devpit/protocol";
import { FakeCloud, until } from "../fake-cloud.ts";

const TOKEN = "tok_devflow_h1_0123456789abcdefghijklmnopqrstuv";
let cloud: FakeCloud | undefined;
let conn: Connection | undefined;
afterEach(() => {
  conn?.stop();
  cloud?.stop();
});

const textEvent = (seq: number): NodeToCloud => ({
  v: 1,
  type: "turn.event",
  turnId: "t1",
  seq,
  event: { kind: "text", text: "a".repeat(200_000) },
});

test("devflow h1: a message over the wire limit does not evict the offline backlog", async () => {
  let helloId: string | undefined;
  const fake = new FakeCloud({
    onHello: (h) => {
      helloId = h.id ?? "h0";
      return undefined;
    },
  });
  cloud = fake;
  const c = new Connection({
    url: fake.url,
    token: TOKEN,
    hello: () => ({
      protocol: PROTOCOL_VERSION,
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: [],
    }),
    onMessage: () => {},
    backoff: { baseMs: 20, maxMs: 100 },
    queueBytes: 1_500_000,
  });
  conn = c;
  c.start();
  await until(() => helloId !== undefined);
  for (const seq of [0, 1, 2, 3, 4]) c.send(textEvent(seq));
  // A model-written tool_use input of 1.2 M characters: over the 1 MiB either side accepts.
  c.send({
    v: 1,
    type: "turn.event",
    turnId: "t1",
    seq: 5,
    event: {
      kind: "tool_use",
      toolUseId: "tu1",
      name: "Write",
      input: { content: "b".repeat(1_200_000) },
    },
  });
  const welcome: CloudToNode = {
    v: 1,
    type: "welcome",
    ...(helloId ? { re: helloId } : {}),
    nodeId: "n1",
    accountId: "acc1",
    heartbeatSec: 30,
  };
  fake.send(welcome);
  await until(() => c.online);
  // A sentinel sent online: once it arrives, everything flushed before it has been read.
  c.send({
    v: 1,
    type: "turn.event",
    turnId: "t1",
    seq: 99,
    event: { kind: "text_delta", text: "end" },
  });
  await fake.waitFor("turn.event", (m) => m.seq === 99);
  const seqs = fake.messages("turn.event").map((m) => m.seq);
  if (JSON.stringify(seqs) !== JSON.stringify([0, 1, 2, 3, 4, 99])) {
    throw new Error(
      `devflow-hole h1: oversized message evicted the backlog (cloud got ${JSON.stringify(seqs)})`,
    );
  }
});
