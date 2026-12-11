import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-two-links: a home reached through two links skips the open folder holding the middle link", async () => {
  // link -> shared/hop -> real. shared is open to every account with no sticky bit,
  // so any account can swap shared/hop and point the home somewhere else.
  const shared = join(home.home, "shared");
  const real = join(home.home, "real");
  await mkdir(shared);
  await chmod(shared, 0o777);
  await mkdir(real, { mode: 0o700 });
  await symlink(real, join(shared, "hop"));
  const link = join(home.home, "link");
  await symlink(join(shared, "hop"), link);
  let refused = false;
  try {
    await writePrivateFile(nodePaths(link).credentials, "{}\n");
  } catch {
    refused = true;
  }
  expect(
    refused,
    "devflow-hole item5-two-links: private file kept behind a link others can swap",
  ).toBe(true);
});
