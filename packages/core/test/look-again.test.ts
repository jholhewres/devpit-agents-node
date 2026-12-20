import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { type Detected, DevpitNode, nodePaths } from "@devpit/node-core";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let found: Detected;
let running: number;

beforeEach(async () => {
  home = await tempHome("dpn-look-");
  cloud = new FakeCloud();
  running = 0;
  found = {
    clis: [{ name: "claude", installed: true, loggedIn: false }],
    tmux: { installed: false },
  };
  node = new DevpitNode({
    paths: nodePaths(join(home.home, "node")),
    credentials: {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "x",
    },
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "studio",
    detect: async () => found,
  });
  node.count("turns", () => running);
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

const hellos = () => cloud.messages("hello");

test("a login is told without connecting again; tmux, with it", async () => {
  found = { ...found, clis: [{ name: "claude", installed: true, loggedIn: true }] };
  const before = cloud.messages("settings.state").length;
  await node.lookAgain();
  await until(() => cloud.messages("settings.state").length > before);
  expect(hellos()).toHaveLength(1);
  found = { ...found, tmux: { installed: true } };
  await node.lookAgain();
  await until(() => hellos().length === 2);
  expect(hellos()[1]?.capabilities).toContain("tmux");
});

test("while a turn runs it does not connect again: it is seen at a later look", async () => {
  running = 1;
  found = { ...found, tmux: { installed: true } };
  await node.lookAgain();
  expect(node.detection.tmux.installed).toBe(false);
  running = 0;
  await node.lookAgain();
  await until(() => hellos().length === 2);
  expect(node.detection.tmux.installed).toBe(true);
});
