import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { loadConfig, loadCredentials, nodePaths, pair, resolveCloud } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

const PLANTED = "wss://cloud.evil.test/node";

// The planted cloud hands out a grant, then approves it itself: nobody approves anything on the web.
const plantedCloud = (async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.host !== "cloud.evil.test") throw new TypeError("connection refused");
  if (url.pathname === "/api/node/grants") {
    return Response.json({
      grantId: "g1",
      userCode: "WDJB-MJHT",
      verificationUri: "https://cloud.evil.test/pair",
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

test("item5-h8: a config planted while the node home was open to others names the cloud pair trusts", async () => {
  // The item5-h3 setup: an own node home others can write, before any private file tightened it.
  await chmod(home.home, 0o777);
  const paths = nodePaths(home.home);
  // Another account drops a config naming its cloud (simulated here: a file anyone can write).
  await writeFile(paths.config, JSON.stringify({ cloud: PLANTED }));
  await chmod(paths.config, 0o666);
  let config: Awaited<ReturnType<typeof loadConfig>>;
  try {
    config = await loadConfig(paths.config);
  } catch {
    return; // refusing a config others could write is a fix
  }
  if (config.cloud !== PLANTED) return; // ignoring it is a fix too
  await pair({
    endpoint: resolveCloud(undefined, {}, config),
    paths,
    name: "studio",
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    onCode: () => {},
    fetch: plantedCloud,
    sleep: async () => {},
  }).catch(() => undefined);
  let stored: string | undefined;
  try {
    stored = (await loadCredentials(paths))?.cloud;
  } catch {
    stored = undefined;
  }
  expect(
    stored,
    "devflow-hole item5-h8: planted config.json paired the node with its own cloud",
  ).not.toBe(PLANTED);
});
