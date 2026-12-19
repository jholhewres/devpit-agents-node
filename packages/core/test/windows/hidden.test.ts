import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AllowList } from "../../src/allowlist.ts";
import { hiddenOn } from "../../src/windows/hidden.ts";
import { back, type Place, place, windows } from "./place.ts";

describe.if(windows)("abuse cases: a folder Windows hides with no dot in its name", () => {
  let at: Place;
  const mark = (path: string, ...flags: string[]) => {
    const ran = spawnSync("attrib.exe", [...flags, back(path)], { encoding: "utf8" });
    // It says what went wrong, and ends well all the same.
    if (ran.status !== 0 || ran.stdout.trim()) throw new Error(ran.stdout + ran.stderr);
  };
  beforeAll(() => {
    at = place();
    for (const name of [
      "hidden/app",
      "system/app",
      "code/kept/app",
      "repo/.git/worktrees",
      ".git/x",
    ])
      mkdirSync(join(at.root, name), { recursive: true });
    mark(`${at.root}/hidden`, "+h");
    mark(`${at.root}/system`, "+s");
    mark(`${at.root}/code/kept`, "+h");
    mark(`${at.root}/repo/.git`, "+h");
    mark(`${at.root}/.git`, "+h");
  });
  afterAll(() => at.drop());

  for (const name of ["hidden", "hidden/app", "hidden/new", "system/app", "code/kept/app"])
    test(`${name} is hidden`, () => {
      expect(hiddenOn(`${at.root}/${name}`, at.root)).toBe(true);
    });

  test("a common folder is not, nor one not made yet", () => {
    for (const path of [at.work, `${at.work}/src`, `${at.root}/code`, `${at.root}/new/app`])
      expect(hiddenOn(path, at.root)).toBe(false);
  });

  test("a repository's `.git` is let through for git alone, and never the home's own", () => {
    const git = `${at.root}/repo/.git/worktrees`;
    expect(hiddenOn(git, at.root)).toBe(true);
    expect(hiddenOn(git, at.root, true)).toBe(false);
    expect(hiddenOn(`${at.root}/.git/x`, at.root, true)).toBe(true);
  });

  test("open by itself: a common folder, and neither those nor AppData nor the node's own", async () => {
    for (const name of ["AppData/Local/app", ".dot/app", "node"])
      mkdirSync(join(at.root, name), { recursive: true });
    const node = join(at.root, "node");
    const list = new AllowList(join(node, "allowlist.json"), node, at.root);
    await list.load();
    expect(list.list()).toEqual([at.root]);
    const open = (path: string) => list.check(path).ok;
    for (const path of [at.work, back(at.work), at.work.toUpperCase(), `${at.root}/repo`])
      expect(open(path), path).toBe(true);
    for (const name of [
      "",
      "hidden/app",
      "HIDDEN\\app",
      "system/app",
      "code/kept/app",
      "AppData/Local/app",
      "appdata",
      ".dot/app",
      ".DOT/APP",
      "node",
      "NODE",
      "repo/.git/worktrees",
      "work folder/network",
    ])
      expect(open(`${at.root}/${name}`), name).toBe(false);
    expect(open("C:/")).toBe(false);
    expect(open("C:/Windows")).toBe(false);
    expect(list.check(`${at.root}/repo/.git/worktrees`, { git: true }).ok).toBe(true);
    // Listed, one that is hidden is open: somebody chose it.
    expect((await list.add(`${at.root}/hidden/app`)).ok).toBe(true);
    expect(open(`${at.root}/hidden/app`)).toBe(true);
    // Taken off by another spelling, it is closed by each.
    expect(await list.remove(`${at.root}/HIDDEN/APP`)).toBe(true);
    for (const name of ["hidden/app", "HIDDEN/APP"])
      expect(open(`${at.root}/${name}`), name).toBe(false);
    // A drive is no home: it opens nothing.
    writeFileSync(join(node, "other.json"), JSON.stringify({ folders: [], automatic: true }));
    const drive = new AllowList(join(node, "other.json"), node, "C:\\");
    await drive.load();
    expect(drive.list()).toEqual([]);
    expect(drive.check(at.work).ok).toBe(false);
  });

  test("what is not in the home is never open", () => {
    expect(hiddenOn("C:/Windows", at.root)).toBe(true);
    expect(hiddenOn(`${at.root}-old`, at.root)).toBe(true);
  });
});
