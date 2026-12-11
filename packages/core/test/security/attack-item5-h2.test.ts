import { afterEach, beforeEach, expect, test } from "bun:test";
import { loadCredentials, nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

const base = {
  nodeId: "n1",
  accountId: "acc1",
  token: "t".repeat(40),
  cloud: "wss://agents.devpit.app/node",
  pairedAt: "2026-12-11T00:00:00.000Z",
};
// None of these can come out of pair(): it stores only a checked endpoint and a [A-Za-z0-9_.-] token.
const tampered = [
  { ...base, cloud: "ws://198.51.100.7/node" },
  { ...base, cloud: "http://cloud.test" },
  { ...base, token: `${"t".repeat(32)}\r\nX-Injected: 1` },
];

test("item5-h2: credentials pairing would never write still load", async () => {
  const paths = nodePaths(home.home);
  let accepted = 0;
  for (const value of tampered) {
    await writePrivateFile(paths.credentials, JSON.stringify(value));
    try {
      if (await loadCredentials(paths)) accepted++;
    } catch {
      // refused on load: the fix
    }
  }
  expect(accepted, "devflow-hole item5-h2: tampered cloud or token accepted on load").toBe(0);
});
