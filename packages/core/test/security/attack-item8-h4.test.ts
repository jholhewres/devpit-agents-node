import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AllowList } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("devflow h4: a folder holding the home folder is refused", async () => {
  const tmp = await tempHome("devpit-h4-");
  try {
    const root = await realpath(tmp.home);
    const home = join(root, "users", "op");
    const nodeHome = join(root, "srv", "devpit-node");
    await mkdir(join(home, ".claude"), { recursive: true });
    // Private, as a node home must be under any umask.
    await mkdir(nodeHome, { recursive: true, mode: 0o700 });
    // The node home lives outside the home folder, as DEVPIT_NODE_HOME allows.
    const list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, home);
    const added = await list.add(join(root, "users"));
    const reaches = list.check(join(home, ".claude", "credentials")).ok;
    expect(
      added.ok || reaches
        ? "devflow-hole h4: a folder holding the home folder was allowed"
        : "refused",
    ).toBe("refused");
  } finally {
    await tmp.cleanup();
  }
});
