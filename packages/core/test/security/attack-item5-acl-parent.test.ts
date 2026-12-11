import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-acl-parent: a parent whose ACL lets another account write is trusted as our own group's", async () => {
  const parent = join(home.home, "acl");
  await mkdir(parent, { mode: 0o700 });
  // uid 65534 (nobody) stands in for another account; the folder's group stays our own,
  // and the ACL mask shows up as group-write in the mode bits.
  let applied = false;
  try {
    applied = Bun.spawnSync(["setfacl", "-m", "u:65534:rwx", parent]).exitCode === 0;
  } catch {
    applied = false;
  }
  if (!applied) return; // no setfacl or no ACL support here: nothing to show
  let refused = false;
  try {
    await writePrivateFile(nodePaths(join(parent, "node")).credentials, "{}\n");
  } catch {
    refused = true;
  }
  expect(
    refused,
    "devflow-hole item5-acl-parent: private file kept under a folder an ACL opens to another account",
  ).toBe(true);
});
