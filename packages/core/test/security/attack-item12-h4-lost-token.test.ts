import { afterEach, beforeEach, expect, test } from "bun:test";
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
      FAKE_CLAUDE_MODE: "sleep",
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

test("devflow h4: a lost turn's token is revoked as soon as the connection drops", async () => {
  cloud.send(start);
  await cloud.waitFor("turn.event", (e) => e.event.kind === "text_delta");
  const config = await Bun.file(join(home.home, "claude.mcp.json")).json();
  const token = String(config.mcpServers.devpit.headers.Authorization).slice(7);
  expect(mcp.identity(token)).toBeDefined();
  let grantedAtLoss: boolean | undefined;
  // Registered after Turns, so it runs right after Turns' loseAll.
  node.onDisconnect(() => {
    grantedAtLoss = mcp.identity(token) !== undefined;
  });
  cloud.dropAll();
  await until(() => grantedAtLoss !== undefined, 5000);
  if (grantedAtLoss) {
    throw new Error("devflow-hole h4: lost turn token still granted after disconnect");
  }
});
