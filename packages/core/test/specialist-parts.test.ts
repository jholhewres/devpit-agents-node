import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { exec } from "../src/exec.ts";
import { partsOf } from "../src/specialists/parts.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome("dpn-parts-");
  await git("init", "-q");
});
afterEach(() => home.cleanup());

const git = async (...args: string[]) => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false"];
  const done = await exec(["git", ...who, ...args], { cwd: home.home });
  expect(done).toMatchObject({ code: 0 });
};
const put = async (...paths: string[]) => {
  for (const path of paths) {
    await mkdir(dirname(join(home.home, path)), { recursive: true });
    await writeFile(join(home.home, path), "secret text");
  }
};
const many = (dir: string, count: number) =>
  put(...Array.from({ length: count }, (_, i) => `${dir}/f${i}.ts`));
const commit = async () => {
  await git("add", "--all", "--force");
  await git("commit", "-qm", "x");
};
const parts = () => partsOf(home.home, process.env, exec);

test("names folders, largest first, with a package's own instead of what groups them", async () => {
  await put("README.md", "packages/notes.md", "packages/a/x.ts", "packages/a/in/y.ts");
  await put("packages/b/x.ts", "src/1.ts", "src/2.ts", "src/deep/3.ts");
  await commit();
  expect(await parts()).toEqual({
    parts: [
      { path: "src", files: 3 },
      { path: "packages/a", files: 2 },
      { path: "packages/b", files: 1 },
    ],
    partsLeft: 2,
  });
});

test("only the last commit counts, and only files an attack reads", async () => {
  await put("src/a.ts", "src/.env", ".github/x.yml", "src/line\nbreak.ts");
  await symlink("a.ts", join(home.home, "src", "link.ts"));
  await commit();
  await put("src/later.ts", "new/b.ts");
  expect(await parts()).toEqual({ parts: [{ path: "src", files: 1 }], partsLeft: 1 });
});

test("dependencies and generated folders are no part and are not left out either", async () => {
  await put("node_modules/x/i.js", "dist/a.js", "packages/a/a.ts", "packages/vendor/v.go");
  await put("src/a.ts", "src/dist/b.js");
  await commit();
  // Inside a part they count, as they do for the attack.
  expect(await parts()).toEqual({
    parts: [
      { path: "src", files: 2 },
      { path: "packages/a", files: 1 },
    ],
    partsLeft: 0,
  });
});

test("a folder past what one attack reads is split until each fits or has no folders", async () => {
  await many("src/api", 200);
  await many("src/web/pages", 201);
  await many("src/web/lib", 3);
  await put("src/main.ts", "src/web/index.ts");
  await commit();
  expect(await parts()).toEqual({
    parts: [
      { path: "src/web/pages", files: 201 },
      { path: "src/api", files: 200 },
      { path: "src/web/lib", files: 3 },
    ],
    partsLeft: 2,
  });
});

test("past the most there may be the largest stay, and a path no click takes is left out", async () => {
  await Promise.all(Array.from({ length: 203 }, (_, i) => put(`m${i}/a.ts`)));
  await put("big/a.ts", "big/b.ts", "-x/a.ts", `${"long".repeat(51)}/a.ts`);
  await commit();
  const found = await parts();
  expect(found?.parts).toHaveLength(200);
  expect(found?.parts[0]).toEqual({ path: "big", files: 2 });
  expect(found?.partsLeft).toBe(4 + 2);
});

test("with no commit to read nothing is said", async () => {
  expect(await parts()).toBeUndefined();
  await put("a.ts");
  await commit();
  expect(await parts()).toEqual({ parts: [], partsLeft: 1 });
  await rm(join(home.home, ".git"), { recursive: true });
  expect(await parts()).toBeUndefined();
});
