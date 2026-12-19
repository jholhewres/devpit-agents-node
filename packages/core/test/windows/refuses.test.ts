import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AllowList } from "../../src/allowlist.ts";
import { GIT_MISSING } from "../../src/git-bash.ts";
import { Sessions } from "../../src/sessions/sessions.ts";
import { back, type Place, place, windows } from "./place.ts";

type Admits = { admissible(start: object): { code: string; reason: string } | { folder: string } };

describe.skipIf(!windows)("a session, on Windows", () => {
  let at: Place;
  let list: AllowList;
  beforeAll(async () => {
    at = place();
    const home = join(at.root, "node");
    await mkdir(home);
    list = new AllowList(join(home, "allowlist.json"), home, join(at.root, "nobody"));
    await list.add(at.work);
  });
  afterAll(() => at.drop());

  /** Whether a session may start, asked of the class itself with only what that takes. */
  const admits = (env: Record<string, string | undefined>, folder: string) => {
    const sessions = Object.create(Sessions.prototype) as Admits & { options: object };
    sessions.options = {
      node: { allowList: list, detection: { tmux: { installed: true } } },
      claudeBin: () => "C:\\claude.exe",
      env,
    };
    return sessions.admissible({ folder, cli: "claude", purpose: "task", brief: "x" });
  };

  test("abuse case: without Git for Windows none opens, and the operator is told what is missing", () => {
    const bare = { PATH: "C:\\Windows\\System32", ProgramFiles: back(at.root) };
    expect(admits(bare, at.work)).toEqual({ code: "git_missing", reason: GIT_MISSING });
    expect(GIT_MISSING).toContain("Git for Windows");
  });

  test("with it one opens, in the folder as the disk spells it", () => {
    expect(admits(process.env, back(at.work).toUpperCase())).toMatchObject({ folder: at.work });
    expect(admits(process.env, at.other)).toMatchObject({ code: "folder_not_allowed" });
  });
});
