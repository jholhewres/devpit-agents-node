import { afterEach, test } from "bun:test";
import { Connection } from "@devpit/node-core";
import { PROTOCOL_VERSION } from "@devpit/protocol";
import { FakeCloud, until } from "../fake-cloud.ts";

const TOKEN = "tok_devflow_h4_0123456789abcdefghijklmnopqrstuv";
let cloud: FakeCloud | undefined;
let conn: Connection | undefined;
afterEach(() => {
  conn?.stop();
  cloud?.stop();
});

test("devflow h4: a frame far over the message limit is refused before it is buffered", async () => {
  const fake = new FakeCloud();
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
  });
  conn = c;
  c.start();
  await until(() => c.online);
  // One frame of 8 MiB: eight times the 1 MiB either side accepts.
  fake.sendRaw("x".repeat(8 * 1024 * 1024));
  fake.send({ v: 1, type: "ping", id: "p1" });
  const pongOnFirst = () =>
    fake.received.some((r) => r.socket === 1 && r.message.type === "pong" && r.message.re === "p1");
  // With a frame ceiling the client closes the socket and dials again;
  // without one it buffers the frame and answers the ping on the same socket.
  await until(() => pongOnFirst() || fake.connections >= 2, 8000);
  if (pongOnFirst() && fake.connections === 1) {
    throw new Error("devflow-hole h4: node buffered an 8 MiB frame and kept the socket open");
  }
}, 15_000);
