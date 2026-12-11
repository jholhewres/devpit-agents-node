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

const start = (turnId: string, agentId: string): TurnStart => ({
  v: 1,
  type: "turn.start",
  turnId,
  agent: {
    id: agentId,
    type: "technical",
    name: "Dev",
    prompt: "Be brief.",
    cli: "claude",
    cliSessionId: "shared-sess",
  },
  input: { source: "operator", text: "hi" },
  mcp: { servers: [], loadCliServers: false },
});

test("devflow h7: two agents never resume one CLI session at once", async () => {
  cloud.send(start("turn1", "ag1"));
  await cloud.waitFor("turn.event", (e) => e.turnId === "turn1" && e.event.kind === "text_delta");
  cloud.send(start("turn2", "ag2"));
  const outcome = await Promise.race([
    cloud.waitFor("turn.done", (d) => d.turnId === "turn2").then(() => "refused"),
    cloud.waitFor("turn.event", (e) => e.turnId === "turn2").then(() => "ran"),
  ]);
  if (outcome === "ran") {
    throw new Error("devflow-hole h7: two agents resumed one CLI session at once");
  }
});
