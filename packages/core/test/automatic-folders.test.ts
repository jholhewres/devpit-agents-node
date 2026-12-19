import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AllowList, closed, scopedFolders, unaskedFolders } from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let home: string;
let nodeHome: string;
const file = () => join(nodeHome, "allowlist.json");
const open = async (platform = "linux") => {
  const list = new AllowList(file(), nodeHome, home, platform);
  await list.load();
  return list;
};
const keep = (value: unknown) => writeFile(file(), JSON.stringify(value), { mode: 0o600 });

beforeEach(async () => {
  tmp = await tempHome("devpit-auto-");
  root = await realpath(tmp.home);
  home = join(root, "ana");
  nodeHome = join(home, ".devpit-node");
  for (const folder of [
    "code/app/src",
    "code/api/.git/worktrees/w",
    ".ssh",
    ".config/x",
    "code/.hid/app",
  ])
    await mkdir(join(home, folder), { recursive: true });
  for (const folder of ["Library/Mail", "AppData/Roaming"])
    await mkdir(join(home, folder), { recursive: true });
  await mkdir(nodeHome, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  await mkdir(join(root, "bruno", "code"), { recursive: true });
});
afterEach(() => tmp.cleanup());

describe("a computer with no list", () => {
  test("opens the person's common folders, also one not made yet, and tells the web its home", async () => {
    const list = await open();
    expect(list.automatic).toBe(true);
    expect(list.list()).toEqual([home]);
    for (const folder of ["code", "code/app", "code/app/src", "code/new", "Documents"])
      expect(list.check(join(home, folder))).toEqual({ ok: true, path: join(home, folder) });
  });

  test("a home that is a link is the folder it leads to", async () => {
    await symlink(home, join(root, "link"));
    const list = new AllowList(file(), nodeHome, join(root, "link"));
    await list.load();
    expect(list.list()).toEqual([home]);
    expect(list.check(join(root, "link", "code")).ok).toBe(true);
  });

  test("a home that is the whole disk opens nothing", async () => {
    const list = new AllowList(file(), nodeHome, "/");
    await list.load();
    expect(list.list()).toEqual([]);
    expect(list.check(join(home, "code")).ok).toBe(false);
  });
});

describe("abuse cases: what never opens by itself", () => {
  const never: [string, () => string][] = [
    ["the home itself", () => home],
    ["a hidden folder", () => join(home, ".ssh")],
    ["what is in a hidden folder", () => join(home, ".config", "x")],
    ["a project under a hidden folder", () => join(home, "code", ".hid", "app")],
    ["a hidden folder not made yet", () => join(home, ".aws")],
    ["a repository's own files", () => join(home, "code", "api", ".git")],
    ["the node's own folder", () => nodeHome],
    ["AppData", () => join(home, "AppData", "Roaming")],
    ["the system's", () => "/etc"],
    ["the disk", () => "/"],
    ["what holds the home", () => root],
    ["another person's home", () => join(root, "bruno", "code")],
    ["a name that begins as the home's", () => `${home}-old`],
  ];
  for (const [what, path] of never)
    test(`${what}, named, by a link or by \`..\``, async () => {
      const list = await open();
      const real = path();
      expect(list.check(real).ok).toBe(false);
      await symlink(real, join(home, "code", "way"));
      expect(list.check(join(home, "code", "way")).ok).toBe(false);
      expect(
        list.check(
          `${home}/code/app/../../..${real.startsWith(root) ? real.slice(root.length) : "/../../../../../../.."}`,
        ).ok,
      ).toBe(false);
    });

  test("Library on a Mac, however it is spelled, and a project's own anywhere", async () => {
    const mac = await open("darwin");
    for (const name of ["Library", "library", "LIBRARY/Mail"])
      expect(mac.check(join(home, name)).ok).toBe(false);
    expect(mac.check(join(home, "code", "library")).ok).toBe(true);
    expect((await open()).check(join(home, "library")).ok).toBe(true);
  });

  test("a Mac's home named under /System/Volumes opens nothing", async () => {
    const at = "/System/Volumes/Data/Users/ana";
    const where = { home: at, nodeHome: `${at}/.devpit-node` };
    expect(closed(`${at}/code`, { ...where, platform: "darwin" })).toBe(true);
    expect(closed(`${at}/code`, { ...where, platform: "linux" })).toBe(false);
  });

  test("AppData however it is spelled", async () => {
    const list = await open();
    for (const name of ["appdata", "APPDATA/Local"])
      expect(list.check(join(home, name)).ok).toBe(false);
  });

  test("each of them in capitals", async () => {
    const own = join(home, "tools", "node");
    const profile = join(home, "accounts", "work");
    for (const folder of [own, profile]) await mkdir(folder, { recursive: true, mode: 0o700 });
    const list = new AllowList(file(), own, home, "darwin", () => [profile]);
    await list.load();
    const names = [".SSH", ".CONFIG/x", "code/.HID/app", "LIBRARY/Mail", "APPDATA"];
    // Other folders, on a disk that tells `A` from `a`.
    if (existsSync(join(home, "CODE"))) names.push("TOOLS", "TOOLS/NODE", "ACCOUNTS/WORK");
    for (const name of names) expect(list.check(join(home, name)).ok, name).toBe(false);
    expect(list.check(join(home, "CODE", "app")).ok).toBe(true);
  });

  test("the system's folder under another name of the same folder", async () => {
    // Where a disk tells no case, both names are one folder: here a link in its place.
    await rm(join(home, "AppData"), { recursive: true });
    await mkdir(join(home, "data", "Roaming"), { recursive: true });
    await symlink(join(home, "data"), join(home, "AppData"));
    expect((await open()).check(join(home, "data", "Roaming")).ok).toBe(false);
  });

  test("a node's folder that is not hidden, and a folder that holds it", async () => {
    const own = join(home, "tools", "node");
    await mkdir(own, { recursive: true, mode: 0o700 });
    const list = new AllowList(join(own, "allowlist.json"), own, home);
    await list.load();
    expect(list.check(own).ok).toBe(false);
    expect(list.check(join(own, "agents")).ok).toBe(false);
    expect(list.check(join(home, "tools")).ok).toBe(false);
    expect(list.check(join(home, "tools", "other")).ok).toBe(true);
  });

  test("git is told what a repository keeps in `.git`, never the home's own nor a hidden folder's", async () => {
    const list = await open();
    const git = (path: string) => list.check(join(home, path), { git: true }).ok;
    expect(git("code/api/.git/worktrees/w")).toBe(true);
    expect(git(".git")).toBe(false);
    expect(git(".config/x/.git")).toBe(false);
    expect(git("code/api/.hid")).toBe(false);
    expect(list.ceiling(join(home, "code", "app"))).toBe(home);
  });

  test("a refusal does not say where a link leads", async () => {
    await symlink(join(home, ".ssh"), join(home, "code", "way"));
    const check = (await open()).check(join(home, "code", "way"));
    expect(check.ok || check.reason).not.toContain(".ssh");
  });
});

describe("what is read unasked", () => {
  test("nothing but the session's own folder, whatever its scope names", async () => {
    const list = await open();
    const scope = { kind: "folders" as const, folders: [join(home, "code"), home] };
    expect(scopedFolders(scope, list)).toEqual([home, join(home, "code")]);
    expect(unaskedFolders(undefined, list)).toEqual([]);
    expect(unaskedFolders(scope, list)).toEqual([]);
    // Also not one listed besides.
    await list.add(join(home, "code", "api"));
    expect(unaskedFolders(undefined, list)).toEqual([]);
    await list.setAutomatic(false);
    expect(unaskedFolders(undefined, list)).toEqual([join(home, "code", "api")]);
  });
});

describe("a list a person made", () => {
  test("stays as it is, an empty one too: nothing they took off comes back", async () => {
    for (const folders of [[join(home, "code", "api")], []]) {
      await keep({ folders });
      const list = await open();
      expect(list.automatic).toBe(false);
      expect(list.list()).toEqual(folders);
      expect(list.check(join(home, "code", "app")).ok).toBe(false);
      expect(JSON.parse(await readFile(file(), "utf8"))).toEqual({ folders });
    }
  });

  test("adding to it or taking from it does not change how folders open", async () => {
    const api = join(home, "code", "api");
    await keep({ folders: [] });
    const list = await open();
    await list.add(api);
    await list.remove(api);
    expect((await open()).automatic).toBe(false);
    await list.setAutomatic(true);
    await list.add(api);
    expect((await open()).automatic).toBe(true);
  });

  test("goes and comes back: the list is the same, and an older node reads it alone", async () => {
    const api = join(home, "code", "api");
    await keep({ folders: [api] });
    const list = await open();
    await list.setAutomatic(true);
    expect(list.check(join(home, "code", "app")).ok).toBe(true);
    expect(JSON.parse(await readFile(file(), "utf8")).folders).toEqual([api]);
    await list.setAutomatic(false);
    expect((await open()).list()).toEqual([api]);
    expect(list.check(join(home, "code", "app")).ok).toBe(false);
  });

  test("a folder outside the home opens once listed, beside the common ones", async () => {
    const list = await open();
    const out = join(root, "bruno", "code");
    expect((await list.add(out)).ok).toBe(true);
    expect(list.list()).toEqual([home, out]);
    expect(list.check(out).ok).toBe(true);
    expect(list.check(join(home, "code")).ok).toBe(true);
  });

  test("abuse case: a file that cannot be read, or says something else, opens nothing", async () => {
    for (const text of ["{", "[]", '{"automatic":true}', '{"folders":[],"automatic":"yes"}']) {
      await writeFile(file(), text, { mode: 0o600 });
      const list = new AllowList(file(), nodeHome, home);
      await expect(list.load()).rejects.toThrow();
      expect(list.list()).toEqual([]);
      expect(list.check(join(home, "code")).ok).toBe(false);
    }
  });

  test("abuse case: a running node closes what was automatic once its file cannot be read", async () => {
    const list = await open();
    const errors: string[] = [];
    let changes = 0;
    const stop = list.watch(
      () => changes++,
      (_error, kind) => errors.push(kind),
      { events: false, pollMs: 100 },
    );
    try {
      await writeFile(file(), "{", { mode: 0o600 });
      while (!changes) await Bun.sleep(10);
      expect(errors).toEqual(["unreadable"]);
      expect(list.check(join(home, "code")).ok).toBe(false);
      expect(list.list()).toEqual([]);
    } finally {
      stop();
    }
  });

  test("abuse case: a list that disappears while the node runs does not become automatic", async () => {
    await keep({ folders: [join(home, "code", "app")] });
    const list = await open();
    let changes = 0;
    const stop = list.watch(
      () => changes++,
      () => {},
      { events: false, pollMs: 100 },
    );
    const changed = async (count: number) => {
      while (changes < count) await Bun.sleep(10);
    };
    try {
      await rm(file());
      await changed(1);
      expect(list.automatic).toBe(false);
      expect(list.check(join(home, "code", "app")).ok).toBe(false);
      await keep({ folders: [], automatic: true });
      await changed(2);
      expect(list.check(join(home, "code")).ok).toBe(true);
    } finally {
      stop();
    }
  });

  test("abuse case: a folder added meanwhile never undoes `folders only`", async () => {
    for (let round = 0; round < 10; round++) {
      await keep({ folders: [], automatic: true });
      const [one, other] = [await open(), await open()];
      await Promise.all([one.add(join(home, "code")), other.setAutomatic(false)]);
      const now = await open();
      expect(now.automatic).toBe(false);
      expect(now.listed()).toEqual([join(home, "code")]);
    }
  });

  test("a change tells what opened and what closed, the home included", async () => {
    await keep({ folders: [join(home, "code")] });
    const list = await open();
    const seen: { added: string[]; removed: string[] }[] = [];
    const stop = list.watch(
      ({ added, removed }) => seen.push({ added, removed }),
      () => {},
      { events: false, pollMs: 100 },
    );
    try {
      await (await open()).setAutomatic(true);
      while (seen.length < 1) await Bun.sleep(10);
      await (await open()).setAutomatic(false);
      while (seen.length < 2) await Bun.sleep(10);
      expect(seen).toEqual([
        { added: [home], removed: [] },
        { added: [], removed: [home] },
      ]);
    } finally {
      stop();
    }
  });

  test("abuse case: a folder listed in the home, one that never opens by itself too, is told as it comes and goes", async () => {
    const hidden = join(home, ".config", "x");
    const list = await open();
    const seen: { added: string[]; removed: string[] }[] = [];
    const stop = list.watch(
      ({ added, removed }) => seen.push({ added, removed }),
      () => {},
      { events: false, pollMs: 100 },
    );
    try {
      await (await open()).add(hidden);
      while (seen.length < 1) await Bun.sleep(10);
      expect(list.check(hidden).ok).toBe(true);
      await (await open()).remove(hidden);
      while (seen.length < 2) await Bun.sleep(10);
      expect(list.check(hidden).ok).toBe(false);
      expect(seen).toEqual([
        { added: [hidden], removed: [] },
        { added: [], removed: [hidden] },
      ]);
    } finally {
      stop();
    }
  });
});

describe("abuse cases: where programs and Claude Code keep their data", () => {
  test("snap is closed on Linux, and only in the home itself", async () => {
    await mkdir(join(home, "snap", "browser", "common"), { recursive: true });
    const list = await open("linux");
    expect(list.check(join(home, "snap")).ok).toBe(false);
    expect(list.check(join(home, "snap", "browser", "common")).ok).toBe(false);
    expect(list.check(join(home, "code", "snap")).ok).toBe(true);
    // The other store of programs keeps theirs under a hidden name.
    await mkdir(join(home, ".var", "app", "browser"), { recursive: true });
    expect(list.check(join(home, ".var", "app", "browser")).ok).toBe(false);
  });

  test("a Claude Code profile never opens by itself, nor what holds it or is in it", async () => {
    await mkdir(join(home, "accounts", "work", "projects"), { recursive: true });
    let profiles = () => [join(home, "accounts", "work")];
    const list = new AllowList(file(), nodeHome, home, "linux", () => profiles());
    await list.load();
    for (const folder of ["accounts", "accounts/work", "accounts/work/projects"])
      expect(list.check(join(home, folder)).ok).toBe(false);
    expect(list.check(join(home, "code")).ok).toBe(true);
    profiles = () => {
      throw new Error("unreadable");
    };
    expect(list.check(join(home, "code")).ok).toBe(false);
  });

  test("a name with a character that does not show is refused", async () => {
    const list = await open();
    expect(list.check(join(home, "\u200c.ssh")).ok).toBe(false);
    expect(list.check(join(home, "code", "a\u200db")).ok).toBe(false);
  });

  test("the rule of the system this runs on is taken without being told", async () => {
    const list = new AllowList(file(), nodeHome, home);
    await list.load();
    const own = process.platform === "darwin" ? ["Library", "library"] : ["snap"];
    for (const folder of own) expect(list.check(join(home, folder)).ok).toBe(false);
  });
});
