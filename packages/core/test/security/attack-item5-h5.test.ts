import { afterEach, beforeEach, expect, test } from "bun:test";
import { cloudEndpoint, nodePaths, pair } from "@devpit/node-core";
import { MAX_MESSAGE_BYTES } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-h5: the grant answer is buffered whole, whatever its size", async () => {
  const CHUNK = 64 * 1024;
  const TOTAL = 16 * 1024 * 1024;
  let pulled = 0;
  const flood = (async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          if (pulled >= TOTAL) {
            controller.close();
            return;
          }
          pulled += CHUNK;
          controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  await pair({
    endpoint: cloudEndpoint("ws://127.0.0.1:8787/node"),
    paths: nodePaths(home.home),
    name: "studio",
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    onCode: () => {},
    fetch: flood,
    sleep: async () => {},
  });
  expect(
    pulled,
    "devflow-hole item5-h5: grant answer read past the size ceiling",
  ).toBeLessThanOrEqual(MAX_MESSAGE_BYTES + 2 * CHUNK);
});
