import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AllowList, type Credentials, DevpitNode, nodePaths } from "@devpit/node-core";
import { absolutePath } from "@devpit/protocol";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let nodeHome: string;
let list: AllowList;

beforeEach(async () => {
  tmp = await tempHome("devpit-allow-");
  root = await realpath(tmp.home);
  nodeHome = join(root, "node-home");
  await mkdir(join(root, "work", "app", "src"), { recursive: true });
  await mkdir(join(root, "work", "app-evil"), { recursive: true });
  await mkdir(join(root, "secret"), { recursive: true });
  await mkdir(nodeHome, { recursive: true });
  await writeFile(join(nodeHome, "allowlist.json"), '{"folders":[]}', { mode: 0o600 });
  list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user-home"));
  await list.load();
});
afterEach(() => tmp.cleanup());

describe("allow-list", () => {
  test("add stores the canonical path", async () => {
    await symlink(join(root, "work", "app"), join(root, "link-to-app"));
    const added = await list.add(join(root, "work", "..", "link-to-app"));
    expect(added).toEqual({ ok: true, path: join(root, "work", "app") });
    const fresh = new AllowList(join(nodeHome, "allowlist.json"), nodeHome);
    await fresh.load();
    expect(fresh.list()).toEqual([join(root, "work", "app")]);
  });

  test("free opens any folder of the computer, but none with a key or a login in it", async () => {
    const home = join(root, "user-home");
    const claude = join(home, ".claude-work");
    for (const at of [
      ...[".hidden/app", "code/app", ".claude-work/projects", ".claude-old", ".ssh", ".codex"],
      ...[".aws", ".config/gh", ".config/editor", "logins/acme", ".config/systemd/user"],
      ...[".config/autostart", ".local/bin", ".local/share/devpit-node/versions"],
    ])
      await mkdir(join(home, at), { recursive: true });
    const path = join(nodeHome, "allowlist.json");
    const free = new AllowList(path, nodeHome, home, process.platform, () => [claude]);
    await free.setMode("free");
    await symlink(claude, join(root, "work", "login"));
    await writeFile(join(home, ".claude.json"), "{}");
    await writeFile(join(home, "logins", "acme", ".credentials.json"), "{}");
    const open = (at: string) => free.check(at).ok;
    for (const at of [
      "work/app",
      "secret",
      "user-home/code/app",
      "user-home/.hidden/app",
      "user-home/.config/editor",
    ])
      expect(open(join(root, at))).toBe(true);
    for (const at of ["", "node-home", "node-home/x", "user-home", "work/login"].concat(
      [
        ...[".claude-work", ".claude-work/projects", ".claude-old", ".ssh", ".codex", ".aws"],
        ...[".config", ".config/gh", "logins/acme"],
        // What the system or the node starts by itself.
        ...[".config/systemd/user", ".config/autostart", ".local/bin"],
        ".local/share/devpit-node/versions",
      ].map((name) => `user-home/${name}`),
    ))
      expect(open(join(root, at))).toBe(false);
    for (const at of ["/", "/proc", "/run/user"]) expect(open(at)).toBe(false);
    // What a person is told of before they list it.
    for (const at of [".ssh", ".config", ".config/gh", "logins/acme", ".claude-work/projects"])
      expect(free.keepsLogins(join(home, at))).toBe(true);
    expect(free.keepsLogins(join(root, "work", "login"))).toBe(true);
    for (const at of ["code/app", ".config/editor"])
      expect(free.keepsLogins(join(home, at))).toBe(false);
    // The web is told folders it takes, and an older node reads the common ones alone.
    for (const at of free.list()) expect(absolutePath.safeParse(at).success).toBe(true);
    expect(free.list()).toContain(home);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ automatic: true, free: true });
    await free.setMode("list");
    expect(open(join(root, "work", "app"))).toBe(false);
  });

  test("the policy accepts allowed folders and their subfolders and refuses everything else", async () => {
    await list.add(join(root, "work", "app"));
    expect(list.check(join(root, "work", "app")).ok).toBe(true);
    expect(list.check(join(root, "work", "app", "src")).ok).toBe(true);
    expect(list.check(join(root, "work", "app", "not-yet", "deep")).ok).toBe(true);
    expect(list.check(join(root, "work")).ok).toBe(false);
    expect(list.check(join(root, "secret")).ok).toBe(false);
    expect(list.check("relative/path").ok).toBe(false);
  });

  test("abuse case: on a disk that tells no case apart, remove drops every spelling of a folder", async () => {
    const other = join(root, "work", "APP");
    if (!existsSync(other)) return;
    expect((await list.add(join(root, "work", "app"))).ok).toBe(true);
    expect((await list.add(other)).ok).toBe(true);
    expect(await list.remove(other)).toBe(true);
    expect(list.list()).toEqual([]);
  });

  test("remove drops a folder", async () => {
    await list.add(join(root, "work", "app"));
    expect(await list.remove(join(root, "work", "app"))).toBe(true);
    expect(list.list()).toEqual([]);
  });
});

describe("abuse cases", () => {
  test("a path with ../ leaving an allowed folder is refused", async () => {
    await list.add(join(root, "work", "app"));
    expect(list.check(`${join(root, "work", "app")}/../../secret`).ok).toBe(false);
    expect(list.check(`${join(root, "work", "app")}/src/../../app-evil`).ok).toBe(false);
  });

  test("a symlink inside an allowed folder pointing outside is refused", async () => {
    await list.add(join(root, "work", "app"));
    await symlink(join(root, "secret"), join(root, "work", "app", "escape"));
    expect(list.check(join(root, "work", "app", "escape")).ok).toBe(false);
    expect(list.check(join(root, "work", "app", "escape", "new-file")).ok).toBe(false);
  });

  test("a sibling with a shared prefix is refused", async () => {
    await list.add(join(root, "work", "app"));
    expect(list.check(join(root, "work", "app-evil")).ok).toBe(false);
  });

  test("adding / or a missing path is refused", async () => {
    expect((await list.add("/")).ok).toBe(false);
    expect((await list.add(join(root, "missing"))).ok).toBe(false);
    expect(list.list()).toEqual([]);
  });

  test("adding the home folder or a folder holding the node's state is refused", async () => {
    await mkdir(join(root, "user-home"), { recursive: true });
    expect((await list.add(join(root, "user-home"))).ok).toBe(false);
    expect((await list.add(root)).ok).toBe(false);
    expect((await list.add(nodeHome)).ok).toBe(false);
  });
});

describe("resolution and reload", () => {
  test("a dangling symlink inside an allowed folder that points outside is refused", async () => {
    await list.add(join(root, "work", "app"));
    await symlink(join(root, "secret", "not-yet"), join(root, "work", "app", "dangling"));
    expect(list.check(join(root, "work", "app", "dangling")).ok).toBe(false);
    expect(list.check(join(root, "work", "app", "dangling", "file")).ok).toBe(false);
  });

  test("an allowed folder swapped for a symlink to / does not widen the list", async () => {
    await list.add(join(root, "work", "app"));
    await rename(join(root, "work", "app"), join(root, "work", "app-old"));
    await symlink("/", join(root, "work", "app"));
    expect(list.check("/etc").ok).toBe(false);
    expect(list.check(join(root, "secret")).ok).toBe(false);
    expect(list.check(join(root, "work", "app", "etc")).ok).toBe(false);
  });

  test("`..` after a symlink is applied where the link leads, as the kernel does", async () => {
    await mkdir(join(root, "secret", "deep"), { recursive: true });
    await list.add(join(root, "work", "app"));
    await symlink(join(root, "secret", "deep"), join(root, "work", "app", "jump"));
    // Lexically app/jump/../src is app/src; the kernel reaches secret/src.
    // Written out: path.join would collapse the `..` itself.
    expect(list.check(`${root}/work/app/jump/../src`).ok).toBe(false);
    expect(list.check(`${root}/work/app/src/../src`).ok).toBe(true);
  });

  test("`..` after a missing name is refused: links past it are not known yet", async () => {
    await list.add(join(root, "work", "app"));
    await symlink(join(root, "secret"), join(root, "work", "app", "escape"));
    // Once "missing" exists, the kernel reaches app/escape and follows it to secret.
    expect(list.check(`${root}/work/app/missing/../escape`).ok).toBe(false);
    expect(list.check(`${root}/work/app/missing/new-file`).ok).toBe(true);
  });

  test("a symlink loop is refused, not followed forever", async () => {
    await list.add(join(root, "work", "app"));
    await symlink(join(root, "work", "app", "b"), join(root, "work", "app", "a"));
    await symlink(join(root, "work", "app", "a"), join(root, "work", "app", "b"));
    expect(list.check(join(root, "work", "app", "a")).ok).toBe(false);
  });

  test("a refusal names the path as asked, not where its links lead", async () => {
    await list.add(join(root, "work", "app"));
    await symlink(join(root, "secret"), join(root, "work", "app", "escape"));
    const check = list.check(join(root, "work", "app", "escape"));
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).not.toContain("secret");
  });

  test("entries written by hand get the same refusals as folders add", async () => {
    await writeFile(
      join(nodeHome, "allowlist.json"),
      JSON.stringify({
        folders: [
          "/",
          join(root, "user-home"),
          nodeHome,
          `${root}/work/../work/app`,
          join(root, "work", "app"),
        ],
      }),
      { mode: 0o600 },
    );
    const refused = await list.load();
    expect(list.list()).toEqual([join(root, "work", "app")]);
    expect(refused.length).toBe(4);
  });

  test("a failing change callback does not empty the list and is reported", async () => {
    await list.add(join(root, "work", "app"));
    await list.add(join(root, "work", "app-evil"));
    const errors: string[] = [];
    const stop = list.watch(
      () => {
        throw new Error("callback failed");
      },
      (error, kind) => errors.push(`${kind}:${error.message}`),
      { events: false, pollMs: 50 },
    );
    try {
      const other = new AllowList(
        join(nodeHome, "allowlist.json"),
        nodeHome,
        join(root, "user-home"),
      );
      await other.remove(join(root, "work", "app-evil"));
      await until(() => list.list().length === 1, 3000);
      await Bun.sleep(100);
      expect(list.list()).toEqual([join(root, "work", "app")]);
      expect(errors.length).toBeGreaterThan(0);
      expect(new Set(errors)).toEqual(new Set(["callback:callback failed"]));
    } finally {
      stop();
    }
  });

  test("a folder that cannot be resolved says why", async () => {
    await symlink(join(root, "work", "loop-b"), join(root, "work", "loop-a"));
    await symlink(join(root, "work", "loop-a"), join(root, "work", "loop-b"));
    const added = await list.add(`${root}/work/missing/../app`);
    expect(added).toEqual({
      ok: false,
      reason: "A `..` after a missing folder cannot be resolved.",
    });
    expect(await list.add(join(root, "work", "loop-a"))).toEqual({
      ok: false,
      reason: "Too many symbolic links.",
    });
  });

  test("without change events, the poll alone delivers a removal", async () => {
    await list.add(join(root, "work", "app"));
    await list.add(join(root, "work", "app-evil"));
    const stop = list.watch(
      () => {},
      () => {},
      { events: false, pollMs: 100 },
    );
    try {
      const other = new AllowList(
        join(nodeHome, "allowlist.json"),
        nodeHome,
        join(root, "user-home"),
      );
      await other.remove(join(root, "work", "app-evil"));
      await until(() => list.list().length === 1, 3000);
      expect(list.check(join(root, "work", "app-evil")).ok).toBe(false);
    } finally {
      stop();
    }
  });

  test("a removal from another process reaches the running list, and an unreadable file empties it", async () => {
    await list.add(join(root, "work", "app"));
    await list.add(join(root, "work", "app-evil"));
    const errors: string[] = [];
    let changes = 0;
    const stop = list.watch(
      () => changes++,
      (error) => errors.push(error.message),
    );
    try {
      const other = new AllowList(
        join(nodeHome, "allowlist.json"),
        nodeHome,
        join(root, "user-home"),
      );
      await other.remove(join(root, "work", "app-evil"));
      await until(() => list.list().length === 1, 5000);
      expect(list.check(join(root, "work", "app-evil")).ok).toBe(false);

      await rm(join(nodeHome, "allowlist.json"));
      await writeFile(join(nodeHome, "allowlist.json"), "{broken", { mode: 0o600 });
      await until(() => errors.length > 0, 5000);
      expect(list.list()).toEqual([]);
      expect(list.check(join(root, "work", "app")).ok).toBe(false);
      expect(changes).toBeGreaterThan(1);
    } finally {
      stop();
    }
  });
});

describe("node", () => {
  test("folders add from another process sends a new settings.state", async () => {
    const cloud = new FakeCloud();
    const paths = nodePaths(nodeHome);
    const credentials: Credentials = {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "2026-12-11T00:00:00.000Z",
    };
    const node = new DevpitNode({
      paths,
      credentials,
      url: cloud.url,
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      defaultName: "studio",
      detect: async () => ({ clis: [], tmux: { installed: true } }),
    });
    try {
      await node.start();
      await cloud.waitFor("settings.state");
      const other = new AllowList(paths.allowlist, nodeHome);
      await other.add(join(root, "work", "app"));
      const next = await cloud.waitFor(
        "settings.state",
        (m) => m.settings.allowList.folders.length === 1,
      );
      expect(next.settings.allowList).toEqual({
        folders: [join(root, "work", "app")],
        signed: false,
        mode: "list",
      });

      expect(node.allowList.list()).toEqual([join(root, "work", "app")]);
      expect(JSON.parse(await readFile(paths.allowlist, "utf8")).folders).toEqual([
        join(root, "work", "app"),
      ]);
    } finally {
      await node.stop();
      cloud.stop();
    }
  });
});
