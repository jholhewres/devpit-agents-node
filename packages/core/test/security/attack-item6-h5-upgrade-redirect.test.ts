import { test } from "bun:test";
import { Connection } from "@devpit/node-core";
import { PROTOCOL_VERSION } from "@devpit/protocol";
import { sleep, until } from "../fake-cloud.ts";

const TOKEN = "tok_devflow_h5_0123456789abcdefghijklmnopqrstuv";

test("devflow h5: the bearer token does not follow a redirect of the upgrade", async () => {
  const seen: (string | null)[] = [];
  const sink = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      seen.push(req.headers.get("authorization"));
      return new Response("not here", { status: 404 });
    },
  });
  const redirector = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () =>
      new Response(null, {
        status: 302,
        headers: { location: `http://localhost:${sink.port}/node` },
      }),
  });
  const c = new Connection({
    url: `ws://127.0.0.1:${redirector.port}/node`,
    token: TOKEN,
    hello: () => ({
      protocol: PROTOCOL_VERSION,
      node: { version: "0.1.0", os: "linux", arch: "x64" },
      capabilities: [],
    }),
    onMessage: () => {},
    backoff: { baseMs: 50, maxMs: 50 },
  });
  try {
    c.start();
    await until(() => c.current.kind === "offline", 3000);
    await sleep(200);
  } finally {
    c.stop();
    redirector.stop(true);
    sink.stop(true);
  }
  if (seen.some((a) => a?.includes(TOKEN))) {
    throw new Error("devflow-hole h5: bearer token followed a redirect to another origin");
  }
});
