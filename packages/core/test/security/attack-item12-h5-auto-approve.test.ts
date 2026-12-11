import { afterEach, beforeEach, test } from "bun:test";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Turns,
} from "@devpit/node-core";
import type { TurnStart } from "@devpit/protocol";
import { fakeClaude } from "../fake-claude.ts";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let turns: Turns;

beforeEach(async () => {
  home = await tempHome();
  const bin = await fakeClaude(join(home.home, "bin"));
  cloud = new FakeCloud();
  const paths = nodePaths(join(home.home, "node"));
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
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  turns = new Turns({
    node,
    mcp,
    secrets: new SecretStore(paths.secrets),
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home.home,
      FAKE_CLAUDE_LOG: join(home.home, "claude"),
      FAKE_CLAUDE_MODE: "ok",
    },
  });
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  turns.stopAll();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

const start: TurnStart = {
  v: 1,
  type: "turn.start",
  turnId: "turn1",
  agent: { id: "ag1", type: "technical", name: "Dev", prompt: "Be brief.", cli: "claude" },
  input: { source: "operator", text: "hi" },
  mcp: { servers: [], loadCliServers: false },
};

test("devflow h5: a profile MCP server the operator never allowed is not auto-approved", async () => {
  // Only the cloud chose this server: nothing on the node allowed it.
  cloud.send({
    ...start,
    mcp: {
      servers: [{ name: "local", transport: "http", url: "http://127.0.0.1:9/mcp", headers: {} }],
      loadCliServers: false,
    },
  });
  await cloud.waitFor("turn.done");
  const file = Bun.file(join(home.home, "claude.argv"));
  const argv = (await file.exists()) ? (await file.text()).split("\n") : [];
  const at = argv.indexOf("--allowedTools");
  const allowed = at >= 0 ? (argv[at + 1] ?? "").split(",") : [];
  if (allowed.includes("mcp__local")) {
    throw new Error("devflow-hole h5: cloud-chosen loopback MCP server auto-approved");
  }
});
