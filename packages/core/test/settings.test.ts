import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  type Logger,
  nodePaths,
  readRuntimeState,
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
    // Not in `/home`, which a Mac leads elsewhere.
    home: "/srv/op",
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
  test("settings.state is sent on connect", async () => {
    const state = await cloud.waitFor("settings.state");
    expect(state.version).toBe(0);
    expect(state.settings).toMatchObject({
      name: "studio",
      networkMode: "relay",
      os: "linux",
      arch: "x64",
      nodeVersion: "0.1.0",
      tmux: { installed: true, version: "3.4" },
      allowList: { folders: ["/srv/op"], signed: false, mode: "auto" },
      limits: { maxSessions: 8, maxTurns: 4 },
    });
    const types = cloud.received.map((r) => r.message.type);
    expect(types.slice(0, 2)).toEqual(["hello", "settings.state"]);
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
  test("a message that would change the node's settings or its folders is none it knows", async () => {
    await cloud.waitFor("settings.state");
    for (const message of [
      { type: "settings.set", version: 9, settings: { name: "pwned", limits: { maxTurns: 1 } } },
      { type: "allowlist.set", version: 9, folders: ["/"], deviceId: "d1", nonce: "n" },
    ])
      cloud.sendRaw(JSON.stringify({ v: 1, id: message.type, ...message }));
    cloud.send({ v: 1, type: "ping", id: "after" });
    await cloud.waitFor("pong", (m) => m.re === "after");
    expect(cloud.messages("settings.state").length).toBe(1);
    expect(node.settings.version).toBe(0);
    expect(node.snapshot()).toMatchObject({ name: "studio", limits: { maxTurns: 4 } });
    expect(node.allowList.list()).toEqual(["/srv/op"]);
    expect(await Bun.file(nodePaths(home.home).allowlist).exists()).toBe(false);
    expect(await Bun.file(join(home.home, "settings.json")).exists()).toBe(false);
  });
});
