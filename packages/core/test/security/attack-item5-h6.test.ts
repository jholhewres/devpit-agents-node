import { afterEach, beforeEach, expect, test } from "bun:test";
import { cloudEndpoint, nodePaths, pair } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

const GRANT = {
  grantId: "g1",
  userCode: "WDJB-MJHT",
  verificationUri: "http://127.0.0.1:5173/pair",
  pollSecret: "a".repeat(43),
  interval: 1,
  expiresIn: 60,
};

test("item5-h6: a poll the cloud never answers has no deadline of its own", async () => {
  const caller = new AbortController();
  const signals: Array<AbortSignal | undefined> = [];
  // Answers the grant, then accepts the poll and never answers it.
  const silent = ((_input: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal ?? undefined);
    if (signals.length === 1) return Promise.resolve(Response.json(GRANT));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  }) as typeof fetch;
  const running = pair({
    endpoint: cloudEndpoint("ws://127.0.0.1:8787/node"),
    paths: nodePaths(home.home),
    name: "studio",
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    onCode: () => {},
    fetch: silent,
    sleep: async () => {},
    signal: caller.signal,
  });
  while (signals.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
  // Only Ctrl-C (the caller's signal) can end the poll: nothing bounds it by time.
  const bounded = signals.slice(1).every((s) => s !== undefined && s !== caller.signal);
  caller.abort();
  await running;
  expect(bounded, "devflow-hole item5-h6: poll sent with nothing but Ctrl-C to end it").toBe(true);
});
