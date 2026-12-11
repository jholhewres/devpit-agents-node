import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AllowList, type Credentials, DevpitNode, type Logger, nodePaths } from "@devpit/node-core";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

test("devflow h4: a change callback that throws after a reload leaves a warning in the node's log", async () => {
  const tmp = await tempHome("devpit-attack-h4-");
  const root = await realpath(tmp.home);
  const nodeHome = join(root, "node-home");
  await mkdir(join(root, "work", "app"), { recursive: true });
  await mkdir(nodeHome, { recursive: true, mode: 0o700 });
  const cloud = new FakeCloud();
  const lines: { level: string; message: string }[] = [];
  const at = (level: string) => (message: string) => {
    lines.push({ level, message });
  };
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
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
    // Stands in for any throw in the callback after the reload (a settings.state the wire refuses).
    node.sendSettings = () => {
      throw new Error("settings.state could not be encoded");
    };
    const from = lines.length;
    await new AllowList(paths.allowlist, nodeHome).add(join(root, "work", "app"));
    await until(() => node.allowList.list().length === 1, 5000);
    await Bun.sleep(300);
    const recorded = lines.slice(from).some((l) => l.level === "warn" || l.level === "error");
    expect(
      recorded
        ? "ok"
        : "devflow-hole h4: a failing allow-list callback is swallowed with no log line",
    ).toBe("ok");
  } finally {
    await node.stop();
    cloud.stop();
    await tmp.cleanup();
  }
});
