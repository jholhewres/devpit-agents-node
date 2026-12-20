import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { AgentScope } from "@devpit/protocol";
import { AllowList } from "../src/allowlist.ts";
import { inScope, projectInScope, scopedFolders, scopeWithLink } from "../src/scope.ts";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let list: AllowList;
const scope = (...folders: string[]): AgentScope => ({
  kind: "folders",
  folders,
  projects: [{ id: "p1", name: "App", folder: folders[0] }],
});

beforeEach(async () => {
  tmp = await tempHome("devpit-scope-");
  root = await realpath(tmp.home);
  for (const d of ["work/app/src", "work/api", "work/other", "secret"])
    await mkdir(join(root, d), { recursive: true });
  const nodeHome = join(root, "node");
  await mkdir(nodeHome, { recursive: true, mode: 0o700 });
  list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user"));
});
afterEach(() => tmp.cleanup());

describe("agent scope", () => {
  test("abuse case: a scope folder that is a link holds nothing", async () => {
    const app = join(root, "work", "app");
    const link = join(root, "work", "link");
    await symlink(join(root, "secret"), link);
    expect(inScope(scope(link), join(root, "secret"))).toBe(false);
    expect(inScope(scope(link), link)).toBe(false);
    expect(scopeWithLink(scope(app, link))).toContain(`${link} in the agent's scope is a link`);
    expect(scopeWithLink(scope(app, join(root, "gone")))).toBeUndefined();
    // Through a link, or named so that the link is not its last part.
    for (const through of [`${link}/.`, join(link, "sub"), `${app}/../link`]) {
      await mkdir(join(root, "secret", "sub"), { recursive: true });
      expect(scopeWithLink(scope(through))).toContain("is a link or goes through one");
      expect(inScope(scope(through), join(root, "secret", "sub"))).toBe(false);
    }
    await list.add(join(root, "secret"));
    expect(scopedFolders(scope(link), list)).toEqual([]);
  });

  test("a free scope, or none, allows any path; a folders scope only paths inside its folders", () => {
    const app = join(root, "work", "app");
    expect(inScope(undefined, join(root, "work", "other"))).toBe(true);
    expect(inScope({ kind: "free" }, join(root, "work", "other"))).toBe(true);
    expect(inScope(scope(app), join(app, "src"))).toBe(true);
    expect(inScope(scope(app), app)).toBe(true);
    expect(inScope(scope(app), join(root, "work", "other"))).toBe(false);
    expect(inScope(scope(app), join(root, "work", "app-old"))).toBe(false);
    expect(inScope(scope(app, join(root, "work", "api")), join(root, "work", "api"))).toBe(true);
  });

  test("a folders scope with no folder on this node allows nowhere", async () => {
    const nowhere: AgentScope = { kind: "folders", folders: [] };
    await list.add(join(root, "work"));
    expect(inScope(nowhere, join(root, "work"))).toBe(false);
    expect(projectInScope(nowhere, "p1")).toBe(false);
    expect(scopedFolders(nowhere, list)).toEqual([]);
  });

  test("abuse case: a link inside a scope folder that leads out of it is outside the scope", async () => {
    const app = join(root, "work", "app");
    await symlink(join(root, "secret"), join(app, "escape"));
    expect(inScope(scope(app), join(app, "escape"))).toBe(false);
    expect(inScope(scope(app), join(app, "src", "..", "..", "other"))).toBe(false);
  });

  test("a delegated project must be one the scope names", () => {
    expect(projectInScope(undefined, "p9")).toBe(true);
    expect(projectInScope({ kind: "free" }, "p9")).toBe(true);
    expect(projectInScope(scope(join(root, "work", "app")), "p1")).toBe(true);
    expect(projectInScope(scope(join(root, "work", "app")), "p9")).toBe(false);
    expect(projectInScope({ kind: "folders", folders: [root] }, "p1")).toBe(false);
  });

  test("abuse case: a scope never widens the allow-list; a scoped process sees only allowed folders inside it", async () => {
    await list.setAutomatic(false);
    await list.add(join(root, "work"));
    expect(scopedFolders(undefined, list)).toEqual([join(root, "work")]);
    expect(scopedFolders(scope(join(root, "work", "app")), list)).toEqual([
      join(root, "work", "app"),
    ]);
    // The secret folder is in the scope but not in the allow-list: never shown.
    expect(scopedFolders(scope(join(root, "secret")), list)).toEqual([]);
    expect(scopedFolders(scope(root), list)).toEqual([join(root, "work")]);
  });
});
