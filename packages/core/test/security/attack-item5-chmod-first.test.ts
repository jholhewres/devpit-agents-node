import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { nodePaths, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

test("item5-chmod-first: a folder reached through a swapped home link is tightened before the path is refused", async () => {
  // A folder of the operator's, group-writable on purpose (a team folder).
  const team = join(home.home, "team");
  await mkdir(team);
  await chmod(team, 0o775);
  // The node home sits in a folder open to every account; another account swaps it
  // for a link to the team folder before the operator's next write.
  const shared = join(home.home, "shared");
  await mkdir(shared);
  await chmod(shared, 0o777);
  await symlink(team, join(shared, "node"));
  await writePrivateFile(nodePaths(join(shared, "node")).credentials, "{}\n").catch(
    () => undefined,
  );
  expect(
    (await stat(team)).mode & 0o777,
    "devflow-hole item5-chmod-first: node chmodded a folder before refusing the path to it",
  ).toBe(0o775);
});
