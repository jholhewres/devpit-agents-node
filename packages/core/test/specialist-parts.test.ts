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

test("a folder whose name reads as a secret is not told, only counted", async () => {
  const name = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
  await put(`${name}/x.ts`, "src/a.ts");
  await commit();
  expect(await parts()).toEqual({ parts: [{ path: "src", files: 1 }], partsLeft: 1 });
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

/** A tree as git stores it, made without the files it would name. */
const tree = async (entries: string[]) => {
  const made = await exec(["git", "mktree"], { cwd: home.home, input: `${entries.join("\n")}\n` });
  expect(made.code).toBe(0);
  return made.stdout.trim();
};
const commitTree = async (top: string) => {
  const who = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
  const made = await exec(["git", ...who, "commit-tree", "-m", "x", top], { cwd: home.home });
  await git("update-ref", "HEAD", made.stdout.trim());
};

test("folders named over and over, or too deep, are not read", async () => {
  await put("a.ts");
  await git("add", "a.ts");
  const blob = (await exec(["git", "rev-parse", ":a.ts"], { cwd: home.home })).stdout.trim();
  let deep = await tree([`100644 blob ${blob}\ta.ts`]);
  for (let i = 0; i < 60; i++) deep = await tree([`040000 tree ${deep}\td`]);
  const wide = (count: number) =>
    tree(Array.from({ length: count }, (_, i) => `040000 tree ${deep}\tn${i}`));
  await commitTree(await wide(3));
  expect((await parts())?.parts).toHaveLength(3);
  await commitTree(await wide(2000));
  expect(await parts()).toBeUndefined();
  for (let i = 0; i < 10; i++) deep = await tree([`040000 tree ${deep}\td`]);
  await commitTree(await wide(1));
  expect(await parts()).toBeUndefined();
}, 30_000);

test("folders too deep are not gone down into, whatever the repository allows", async () => {
  await put(`${"d/".repeat(100)}a.ts`);
  await git("add", ".");
  await git("commit", "-qm", "deep");
  await git("config", "core.maxTreeDepth", "4000");
  let said = "";
  const run: typeof exec = async (cmd, options) => {
    const done = await exec(cmd, options);
    said = done.stderr;
    return done;
  };
  expect(await partsOf(home.home, process.env, run)).toBeUndefined();
  expect(said).toContain("depth");
});

test("a folder listed at a huge size is not loaded", async () => {
  await put("a.ts");
  await git("add", "a.ts");
  const blob = (await exec(["git", "rev-parse", ":a.ts"], { cwd: home.home })).stdout.trim();
  // Hidden ones: what git prints of them is small beside what it would hold.
  const names = Array.from({ length: 120_000 }, (_, i) => `${"n".repeat(80)}${i}`).sort();
  const id = Buffer.from(blob, "hex");
  const big = Buffer.concat(names.flatMap((n) => [Buffer.from(`100644 ${n}\0`), id]));
  await writeFile(join(home.home, "big"), big);
  const made = await exec(["git", "hash-object", "-t", "tree", "-w", "--literally", "big"], {
    cwd: home.home,
  });
  expect(made.code).toBe(0);
  await commitTree(made.stdout.trim());
  let said = "";
  const run: typeof exec = async (cmd, options) => {
    const done = await exec(cmd, options);
    said = done.stderr;
    return done;
  };
  expect(await partsOf(home.home, process.env, run)).toBeUndefined();
  expect(said).toContain("over limit");
}, 30_000);

test("a commit the repository puts in place of the last is not the one read", async () => {
  await put("old/a.ts");
  await commit();
  await rm(join(home.home, "old"), { recursive: true });
  await put("new/a.ts");
  await commit();
  await git("replace", "HEAD", "HEAD~1");
  expect((await parts())?.parts).toEqual([{ path: "new", files: 1 }]);
});

test("a repository that lacks objects makes git run nothing to fetch them", async () => {
  await put("src/a.ts");
  await commit();
  await git("config", "core.sshCommand", `touch ${join(home.home, "ran")}; false`);
  await git("config", "remote.origin.url", "ssh://example.invalid/x");
  await git("config", "remote.origin.promisor", "true");
  await git("config", "core.repositoryFormatVersion", "1");
  await git("config", "extensions.partialClone", "origin");
  const { stdout } = await exec(["git", "rev-parse", "HEAD:src"], { cwd: home.home });
  const lost = stdout.trim();
  await rm(join(home.home, ".git/objects", lost.slice(0, 2), lost.slice(2)), { force: true });
  // As a git that does not know the variable would.
  const older: typeof exec = (cmd, options) =>
    exec(["env", "-u", "GIT_NO_LAZY_FETCH", ...cmd], options);
  expect(await partsOf(home.home, process.env, older)).toBeUndefined();
  expect(await Bun.file(join(home.home, "ran")).exists()).toBe(false);
});

test("with no commit to read nothing is said", async () => {
  expect(await parts()).toBeUndefined();
  await put("a.ts");
  await commit();
  expect(await parts()).toEqual({ parts: [], partsLeft: 1 });
  await rm(join(home.home, ".git"), { recursive: true });
  expect(await parts()).toBeUndefined();
});
