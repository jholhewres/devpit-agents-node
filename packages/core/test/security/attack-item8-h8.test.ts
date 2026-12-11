import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { AllowList } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("devflow h8: a link behind a folder the node cannot search is refused", async () => {
  const tmp = await tempHome("devpit-h8-");
  const root = await realpath(tmp.home);
  const nodeHome = join(root, "node-home");
  const app = join(root, "work", "app");
  const locked = join(app, "locked");
  const secret = join(root, "secret");
  try {
    for (const dir of [nodeHome, locked, secret]) await mkdir(dir, { recursive: true });
    const list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user-home"));
    await list.add(app);
    await symlink(secret, join(locked, "escape"));
    await chmod(locked, 0o000);
    const check = list.check(join(locked, "escape"));
    await chmod(locked, 0o755);
    // Once the folder is searchable again, the accepted path leads to secret.
    expect(
      check.ok ? "devflow-hole h8: a link behind an unsearchable folder was accepted" : "refused",
    ).toBe("refused");
  } finally {
    await chmod(locked, 0o755).catch(() => {});
    await tmp.cleanup();
  }
});
