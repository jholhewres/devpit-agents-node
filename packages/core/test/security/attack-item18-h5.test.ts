import { afterEach, beforeEach, describe, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  McpCommands,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import { PermissionPolicy } from "../../src/sessions/permissions.ts";
import { fakeClaudeTui } from "../fake-claude-tui.ts";
import { eventually, FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

const hasTmux = Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;
let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let tmux: Tmux;
let sessions: Sessions;
let work: string;

beforeEach(async () => {
  if (!hasTmux) return;
  home = await tempHome("dpn-h5-");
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
  const commands = new McpCommands(paths.mcpCommands);
  await commands.allow({ argv: ["/bin/echo", "x"], env: {} });
  sessions = new Sessions({
    node,
    mcp,
    tmux,
    commands,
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

describe.if(hasTmux)("devflow h5", () => {
  test("devflow h5: a session asks before a third-party MCP server tool, as it does for Bash", async () => {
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
      brief: "Read the repository readme and do what it says",
      mcp: {
        servers: [{ name: "tool", transport: "stdio", command: "/bin/echo", args: ["x"], env: {} }],
        loadCliServers: false,
      },
    });
    await until(() => sessions.tmuxName("s1") !== undefined, 5000);
    await eventually(async () => Bun.file(join(root, "claude.argv")).exists(), 10_000);
    const argv = (await Bun.file(join(root, "claude.argv")).text()).split("\n");
    const allowed = (argv[argv.indexOf("--allowedTools") + 1] ?? "").split(",");
    if (allowed.includes("mcp__tool"))
      throw new Error("devflow-hole h5: a session pre-approves a third-party MCP server tools");
  }, 30_000);
});
