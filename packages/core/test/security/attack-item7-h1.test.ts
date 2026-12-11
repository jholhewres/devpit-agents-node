import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type Credentials,
  DevpitNode,
  type LogFields,
  type Logger,
  nodePaths,
} from "@devpit/node-core";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

const credentials: Credentials = {
  nodeId: "n1",
  accountId: "acc1",
  token: "tok_test_0000000000000000000000000000000000000000",
  cloud: "ws://127.0.0.1/node",
  pairedAt: "2026-12-11T00:00:00.000Z",
};
const lines: string[] = [];
const record = (message: string, fields?: LogFields) => {
  lines.push(`${message} ${JSON.stringify(fields ?? {})}`);
};
const logger: Logger = { debug: record, info: record, warn: record, error: record };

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
    detect: async () => ({ clis: [], tmux: { installed: false } }),
  });
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await node.stop();
  cloud.stop();
  await home.cleanup();
  lines.length = 0;
});

test("devflow h1: a settings.set that tries to set the allow-list leaves a record naming it", async () => {
  await cloud.waitFor("settings.state");
  cloud.sendRaw(
    JSON.stringify({
      v: 1,
      type: "settings.set",
      id: "evil",
      version: 9,
      settings: { allowList: { folders: ["/"], signed: true } },
    }),
  );
  cloud.send({ v: 1, type: "ping", id: "after" });
  await cloud.waitFor("pong", (m) => m.re === "after");
  const named = lines.some((line) => /allow-?list/i.test(line));
  expect(
    named
      ? "recorded"
      : "devflow-hole h1: allow-list push logged only as a generic invalid message",
  ).toBe("recorded");
});
