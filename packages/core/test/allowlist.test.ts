import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { AllowList, type Credentials, DevpitNode, nodePaths } from "@devpit/node-core";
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
  list = new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user-home"));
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

  test("the policy accepts allowed folders and their subfolders and refuses everything else", async () => {
    await list.add(join(root, "work", "app"));
    expect(list.check(join(root, "work", "app")).ok).toBe(true);
    expect(list.check(join(root, "work", "app", "src")).ok).toBe(true);
    expect(list.check(join(root, "work", "app", "not-yet", "deep")).ok).toBe(true);
    expect(list.check(join(root, "work")).ok).toBe(false);
    expect(list.check(join(root, "secret")).ok).toBe(false);
    expect(list.check("relative/path").ok).toBe(false);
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

describe("node", () => {
  test("folders add from another process sends a new settings.state; allowlist.set is refused", async () => {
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
      });

      cloud.send({
        v: 1,
        type: "allowlist.set",
        id: "a1",
        version: 5,
        folders: ["/etc"],
        deviceId: "d1",
        nonce: "n",
        signature: "s",
      });
      const refused = await cloud.waitFor("error", (m) => m.re === "a1");
      expect(refused.code).toBe("refused");
      await until(() => true);
      expect(node.allowList.list()).toEqual([join(root, "work", "app")]);
    } finally {
      await node.stop();
      cloud.stop();
    }
  });
});
