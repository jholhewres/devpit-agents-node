import { afterEach, beforeEach, describe, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import type { Logger } from "../../src/logger.ts";
import { PermissionPolicy } from "../../src/sessions/permissions.ts";
import { fakeClaudeTui } from "../fake-claude-tui.ts";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

const hasTmux = Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let tmux: Tmux;
let sessions: Sessions;
const lines: { level: string; message: string }[] = [];
const logger: Logger = {
  debug: (message) => void lines.push({ level: "debug", message }),
  info: (message) => void lines.push({ level: "info", message }),
  warn: (message) => void lines.push({ level: "warn", message }),
  error: (message) => void lines.push({ level: "error", message }),
};

beforeEach(async () => {
  if (!hasTmux) return;
  home = await tempHome("dpn-hole-");
  root = await realpath(home.home);
  work = join(root, "work", "app");
  await mkdir(work, { recursive: true });
  const bin = await fakeClaudeTui(join(root, "bin"));
  cloud = new FakeCloud();
  const paths = nodePaths(join(root, "node"));
  const credentials: Credentials = {
    nodeId: "n1",
    accountId: "acc1",
    token: "t".repeat(43),
    cloud: cloud.url,
    pairedAt: "x",
  };
  node = new DevpitNode({
    paths,
    credentials,
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  sessions = new Sessions({
    node,
    mcp,
    tmux,
    secrets: new SecretStore(paths.secrets),
    sessionsDir: paths.sessions,
    permissions: new PermissionPolicy(paths.permissions),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
    hookCommand: [process.execPath, daemonMain, "hook"],
    proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
    env: { PATH: process.env.PATH, HOME: root, FAKE_CLAUDE_LOG: join(root, "claude") },
    pollMs: 100,
    briefFallbackMs: 5000,
    logger,
  });
  await node.start();
  await until(() => node.connection.online);
});

afterEach(async () => {
  if (!hasTmux) return;
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

describe.if(hasTmux)("devpit-hole h11", () => {
  test("a ceiling raised while the node runs leaves a record on the node", async () => {
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req1",
      sessionId: "s1",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      purpose: "task",
      brief: "Fix the failing test",
      mcp: { servers: [], loadCliServers: false },
    } as never);
    await until(() => sessions.tmuxName("s1") !== undefined, 10_000);
    const from = lines.length;
    // What any process of the operator's account can do, without `devpit-node permissions`.
    await writeFile(
      nodePaths(join(root, "node")).permissions,
      JSON.stringify({ default: "full", ceiling: "full" }),
      { mode: 0o600 },
    );
    await Bun.sleep(800);
    const recorded = lines
      .slice(from)
      .some((l) => l.level !== "debug" && /ceiling|permission/i.test(l.message));
    if (!recorded)
      throw new Error("devpit-hole h11: ceiling raised to full with no record on the node");
  }, 30_000);
});
