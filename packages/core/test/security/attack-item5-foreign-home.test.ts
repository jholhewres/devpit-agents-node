import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-foreign-home: a home another account owns is used when its mode shows no group or other write", async () => {
  const realUid = process.getuid?.();
  if (realUid === undefined) return;
  const fake = realUid + 4242;
  const original = process.getuid;
  // This process stands in for another account: the temp home's owner is no longer us.
  process.getuid = () => fake;
  try {
    if (process.getuid?.() !== fake) return; // cannot stand in here: nothing to show
    await chmod(home.home, 0o755);
    let refused = false;
    try {
      await writePrivateFile(nodePaths(home.home).credentials, "{}\n");
    } catch {
      refused = true;
    }
    expect(
      refused,
      "devflow-hole item5-foreign-home: private file kept in a home another account owns",
    ).toBe(true);
  } finally {
    process.getuid = original;
  }
});
