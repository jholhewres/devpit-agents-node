import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-h11: a node home inside a folder any account can rename into is trusted", async () => {
  // DEVPIT_NODE_HOME on a shared path: the home is this account's, its parent is open to all with no sticky bit.
  const shared = join(home.home, "shared");
  await mkdir(shared);
  await chmod(shared, 0o777);
  let refused = false;
  try {
    await writePrivateFile(nodePaths(join(shared, "node")).credentials, "{}\n");
  } catch {
    refused = true;
  }
  expect(refused, "devflow-hole item5-h11: private file kept under a parent others can swap").toBe(
    true,
  );
});
