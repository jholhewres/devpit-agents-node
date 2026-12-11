import { test } from "bun:test";
import { Connection, type Logger } from "@devpit/node-core";
import { PROTOCOL_VERSION } from "@devpit/protocol";

const TOKEN = "tok_devflow_h6_0123456789abcdefghijklmnopqrstuv";

test("devflow h6: an error raised while opening the socket never carries the token into the log", () => {
  const lines: string[] = [];
  const push = (m: string, f?: Record<string, unknown>) => {
    lines.push(`${m} ${JSON.stringify(f ?? {})}`);
  };
  const logger: Logger = { debug: push, info: push, warn: push, error: push };
  const c = new Connection({
    url: "ws://127.0.0.1:9/node",
    token: TOKEN,
    hello: () => ({
      protocol: PROTOCOL_VERSION,
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: [],
    }),
    onMessage: () => {},
    logger,
    backoff: { baseMs: 60_000, maxMs: 60_000 },
    // A runtime that quotes the header it rejects, as some HTTP stacks do.
    createSocket: (_url, headers) => {
      throw new Error(`invalid header value: ${headers.authorization}`);
    },
  });
  c.start();
  c.stop();
  if (lines.some((l) => l.includes(TOKEN))) {
    throw new Error("devflow-hole h6: token reached the log through a socket error message");
  }
});
