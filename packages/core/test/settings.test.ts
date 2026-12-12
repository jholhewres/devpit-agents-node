import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  type Logger,
  nodePaths,
  readRuntimeState,
  SettingsStore,
} from "@devpit/node-core";
import { eventually, FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

const credentials: Credentials = {
  nodeId: "n1",
  accountId: "acc1",
  token: "tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2",
  cloud: "ws://127.0.0.1/node",
  pairedAt: "2026-12-11T00:00:00.000Z",
};
const logs: string[] = [];
const logger: Logger = {
  debug: (m) => logs.push(m),
  info: (m) => logs.push(m),
  warn: (m) => logs.push(m),
  error: (m) => logs.push(m),
};

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;

beforeEach(async () => {
  home = await tempHome();
  cloud = new FakeCloud();
  node = new DevpitNode({
    paths: nodePaths(home.home),
    credentials,
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "studio",
    logger,
    detect: async () => ({
      clis: [{ name: "claude", installed: true, version: "2.1.345", loggedIn: true }],
      tmux: { installed: true, version: "3.4" },
    }),
  });
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await node.stop();
  cloud.stop();
  await home.cleanup();
  logs.length = 0;
});

describe("settings", () => {
  test("settings.state is sent on connect, then node.health", async () => {
    const state = await cloud.waitFor("settings.state");
    await cloud.waitFor("node.health");
    expect(state.version).toBe(0);
    expect(state.settings).toMatchObject({
      name: "studio",
      networkMode: "relay",
      os: "linux",
      arch: "x64",
      nodeVersion: "0.1.0",
      tmux: { installed: true, version: "3.4" },
      allowList: { folders: [], signed: false },
      limits: { maxSessions: 8, maxTurns: 4 },
    });
    const types = cloud.received.map((r) => r.message.type);
    expect(types.slice(0, 3)).toEqual(["hello", "settings.state", "node.health"]);
  });

  test("a newer settings.set is applied and acknowledged, an older one ignored", async () => {
    cloud.send({
      v: 1,
      type: "settings.set",
      id: "s1",
      version: 3,
      settings: { name: "desk", limits: { maxSessions: 2 } },
    });
    const ack = await cloud.waitFor("settings.state", (m) => m.re === "s1");
    expect(ack.version).toBe(3);
    expect(ack.settings.name).toBe("desk");
    expect(ack.settings.limits).toEqual({
      maxSessions: 2,
      maxTurns: 4,
      maxExtractions: 1,
      ceiling: { maxSessions: 8, maxTurns: 4, maxExtractions: 1 },
    });

    cloud.send({ v: 1, type: "settings.set", id: "s2", version: 2, settings: { name: "old" } });
    const ignored = await cloud.waitFor("settings.state", (m) => m.re === "s2");
    expect(ignored.version).toBe(3);
    expect(ignored.settings.name).toBe("desk");
    expect(await Bun.file(join(home.home, "settings.json")).json()).toMatchObject({
      version: 3,
      name: "desk",
    });
  });

  test("two settings changes in flight at once: only the newer one stays", async () => {
    const store = new SettingsStore(join(home.home, "settings.json"));
    await store.load();
    const [newer, older] = await Promise.all([
      store.apply({ version: 3, settings: { name: "three" } }),
      store.apply({ version: 2, settings: { name: "two" } }),
    ]);
    expect([newer, older]).toEqual([true, false]);
    const again = new SettingsStore(join(home.home, "settings.json"));
    await again.load();
    expect([again.version, again.name]).toEqual([3, "three"]);
  });

  test("the node writes its state for status, without the token", async () => {
    const { state: path } = nodePaths(home.home);
    await eventually(async () => (await readRuntimeState(path))?.connection === "online");
    const state = await readRuntimeState(path);
    expect(state).toMatchObject({ pid: process.pid, connection: "online", nodeId: "n1" });
    expect(await Bun.file(nodePaths(home.home).state).text()).not.toContain("SECRET");
  });
});

describe("what runs, in the state file", () => {
  test("is written when it changes, and not again while it is the same or after the stop", async () => {
    const path = nodePaths(home.home).state;
    let turns = 0;
    node.count("turns", () => turns);
    // It is written while the node still connects, too.
    await eventually(async () => (await readRuntimeState(path))?.connection === "online");
    const first = await readRuntimeState(path);
    expect(first).toMatchObject({ connection: "online", turns: 0 });
    node.recount();
    turns = 2;
    node.recount();
    await eventually(async () => (await readRuntimeState(path))?.turns === 2);
    expect(await readRuntimeState(path)).toMatchObject({ connection: "online", nodeId: "n1" });
    await node.stop();
    turns = 5;
    node.recount();
    await Bun.sleep(50);
    expect((await readRuntimeState(path))?.turns).toBe(2);
  });
});

describe("abuse cases", () => {
  test("a settings.set that carries the allow-list is refused and changes nothing", async () => {
    await cloud.waitFor("settings.state");
    cloud.sendRaw(
      JSON.stringify({
        v: 1,
        type: "settings.set",
        id: "evil",
        version: 9,
        settings: { name: "pwned", allowList: { folders: ["/"], signed: true } },
      }),
    );
    cloud.send({ v: 1, type: "ping", id: "after" });
    await cloud.waitFor("pong", (m) => m.re === "after");
    expect(cloud.messages("settings.state").some((m) => m.re === "evil")).toBe(false);
    expect(node.settings.version).toBe(0);
    expect(node.snapshot().name).toBe("studio");
    expect(node.allowList.list()).toEqual([]);
    expect(await Bun.file(join(home.home, "settings.json")).exists()).toBe(false);
  });
});
