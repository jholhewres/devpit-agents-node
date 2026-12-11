import { test } from "bun:test";
import { Connection } from "@devpit/node-core";
import { PROTOCOL_VERSION } from "@devpit/protocol";

const TOKEN = "tok_devflow_h3_0123456789abcdefghijklmnopqrstuv";

test("devflow h3: the bearer token is never handed to a plain ws URL on a remote host", () => {
  const handed: string[] = [];
  let conn: Connection | undefined;
  try {
    conn = new Connection({
      url: "ws://192.0.2.1/node",
      token: TOKEN,
      hello: () => ({
        protocol: PROTOCOL_VERSION,
        node: { version: "0.1.0", os: "linux", arch: "x64" },
        capabilities: [],
      }),
      onMessage: () => {},
      backoff: { baseMs: 60_000, maxMs: 60_000 },
      // No network: the factory records what the connection would send, then fails.
      createSocket: (_url, headers) => {
        handed.push(headers.authorization ?? "");
        throw new Error("no socket in this test");
      },
    });
    conn.start();
  } catch {
    // A connection that refuses the URL when built or started is the fix.
  } finally {
    conn?.stop();
  }
  if (handed.some((h) => h.includes(TOKEN))) {
    throw new Error("devflow-hole h3: bearer token handed to a plain ws URL on a remote host");
  }
});
