import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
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

  test("what is not in the home is never open", () => {
    expect(hiddenOn("C:/Windows", at.root)).toBe(true);
    expect(hiddenOn(`${at.root}-old`, at.root)).toBe(true);
  });
});
