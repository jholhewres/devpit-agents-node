import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, stat } from "node:fs/promises";
import { nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-h3: an existing group/world-writable node home is used as is", async () => {
  // A home pre-created by another account, or a DEVPIT_NODE_HOME on a shared path.
  await chmod(home.home, 0o777);
  let refused = false;
  try {
    await writePrivateFile(nodePaths(home.home).credentials, "{}\n");
  } catch {
    refused = true;
  }
  const loose = (await stat(home.home)).mode & 0o022;
  expect(
    refused || loose === 0,
    "devflow-hole item5-h3: private file written into a group/world-writable home",
  ).toBe(true);
});
