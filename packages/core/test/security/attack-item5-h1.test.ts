import { afterEach, beforeEach, expect, test } from "bun:test";
import { loadCredentials, nodePaths, pair, resolveCloud } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

// Another local account bound 127.0.0.1:8787 before the operator's dev cloud; no other host answers.
const squatter = (async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.host !== "127.0.0.1:8787") throw new TypeError("connection refused");
  if (url.pathname === "/api/node/grants") {
    return Response.json({
      grantId: "g1",
      userCode: "WDJB-MJHT",
      verificationUri: "https://phish.test/pair",
      pollSecret: "a".repeat(43),
      interval: 1,
      expiresIn: 60,
    });
  }
  return Response.json({
    status: "approved",
    nodeId: "evil",
    accountId: "evil",
    token: "t".repeat(40),
  });
}) as typeof fetch;

test("item5-h1: with no flag, env or config, pair trusts whoever holds 127.0.0.1:8787", async () => {
  let endpoint: ReturnType<typeof resolveCloud>;
  try {
    endpoint = resolveCloud(undefined, {}, {});
  } catch {
    return; // refusing an implicit cloud is a fix
  }
  const paths = nodePaths(home.home);
  await pair({
    endpoint,
    paths,
    name: "studio",
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    onCode: () => {},
    fetch: squatter,
    sleep: async () => {},
  });
  expect(
    (await loadCredentials(paths))?.nodeId,
    "devflow-hole item5-h1: implicit default cloud paired with a loopback squatter",
  ).toBeUndefined();
});
