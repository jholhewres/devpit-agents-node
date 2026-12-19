import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  AllowList,
  type Credentials,
  DevpitNode,
  type LogFields,
  type Logger,
  nodePaths,
} from "@devpit/node-core";
import { FakeCloud } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

test("devflow h6: a folder granted on disk is named in the node's log", async () => {
  const tmp = await tempHome("devpit-h6-");
  const cloud = new FakeCloud();
  const lines: string[] = [];
  const record = (message: string, fields?: LogFields) => {
    lines.push(`${message} ${JSON.stringify(fields ?? {})}`);
  };
  const logger: Logger = { debug: record, info: record, warn: record, error: record };
  const root = await realpath(tmp.home);
  const nodeHome = join(root, "node-home");
  const granted = join(root, "work", "app");
  await mkdir(granted, { recursive: true });
  await mkdir(nodeHome, { recursive: true });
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
    logger,
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  try {
    await node.start();
    await cloud.waitFor("settings.state");
    await new AllowList(paths.allowlist, nodeHome).add(granted);
    await cloud.waitFor("settings.state", (m) => m.settings.allowList.folders.includes(granted));
    expect(
      lines.some((line) => line.includes(granted))
        ? "recorded"
        : "devflow-hole h6: a folder granted to agents left no record of which",
    ).toBe("recorded");
  } finally {
    await node.stop();
    cloud.stop();
    await tmp.cleanup();
  }
});
