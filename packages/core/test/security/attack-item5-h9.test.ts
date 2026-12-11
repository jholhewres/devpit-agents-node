import { afterEach, beforeEach, expect, test } from "bun:test";
import { nodePaths, pair } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-h9: pair sends the poll secret to an http base it never ties to the cloud it stores", async () => {
  const origins: string[] = [];
  const spy = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    origins.push(url.origin);
    if (url.pathname.endsWith("/api/node/grants")) {
      return Response.json({
        grantId: "g1",
        userCode: "WDJB-MJHT",
        verificationUri: "https://agents.example.test/pair",
        pollSecret: "a".repeat(43),
        interval: 1,
        expiresIn: 60,
      });
    }
    return Response.json({
      status: "approved",
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(40),
    });
  }) as typeof fetch;
  // An embedder builds the endpoint by hand: ws is checked, http is not.
  await pair({
    endpoint: { ws: "wss://agents.example.test/node", http: "http://198.51.100.7" },
    paths: nodePaths(home.home),
    name: "studio",
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    onCode: () => {},
    fetch: spy,
    sleep: async () => {},
  }).catch(() => undefined);
  expect(
    origins.every((origin) => origin === "https://agents.example.test"),
    "devflow-hole item5-h9: grant and poll went to a host the stored cloud does not name",
  ).toBe(true);
});
