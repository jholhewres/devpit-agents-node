import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AllowList } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("devflow h5: the node home under another spelling is refused", async () => {
  const tmp = await tempHome("devpit-h5-");
  try {
    const root = await realpath(tmp.home);
    const nodeHome = join(root, "node-home");
    await mkdir(nodeHome, { recursive: true });
    // On a case-insensitive filesystem (macOS by default) both names reach one folder.
    const other = join(root, "NODE-HOME");
    const spelling = existsSync(other) ? other : nodeHome;
    const list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user-home"));
    const added = await list.add(spelling);
    expect(
      added.ok ? "devflow-hole h5: the node home was allowed under another spelling" : "refused",
    ).toBe("refused");
  } finally {
    await tmp.cleanup();
  }
});
