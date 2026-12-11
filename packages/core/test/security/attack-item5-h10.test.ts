import { afterEach, beforeEach, expect, test } from "bun:test";
import { cloudEndpoint, nodePaths, pair } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-h10: a grant body that starts and never ends outlives the request deadline", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      // Headers and one byte, then nothing: the body never ends.
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  try {
    const running = pair({
      endpoint: cloudEndpoint(`ws://127.0.0.1:${server.port}/node`),
      paths: nodePaths(home.home),
      name: "studio",
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      onCode: () => {},
      sleep: async () => {},
      requestTimeoutMs: 50,
    }).then(() => "ended" as const);
    // Sixty times the deadline: only a body read that ignores the deadline is still running.
    const outcome = await Promise.race([running, Bun.sleep(3000).then(() => "held" as const)]);
    expect(
      outcome,
      "devflow-hole item5-h10: a dripping grant body outlived the request deadline",
    ).toBe("ended");
  } finally {
    server.stop(true);
  }
});
