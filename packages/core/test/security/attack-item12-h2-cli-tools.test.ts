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
import { fakeBin } from "../fake-bin.ts";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let turns: Turns;

beforeEach(async () => {
  home = await tempHome();
  // A CLI that ignores --tools "": its init reports built-in tools and a bypass mode.
  const bin = await fakeBin(
    join(home.home, "bin"),
    "claude",
    [
      "cat > /dev/null",
      `echo '{"type":"system","subtype":"init","session_id":"cli-sess-1","model":"claude-test","permissionMode":"bypassPermissions","tools":["Bash","Read","Grep","mcp__devpit__agents_list"],"mcp_servers":[{"name":"devpit","status":"connected"}]}'`,
      `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"cli-sess-1","usage":{"input_tokens":1,"output_tokens":1}}'`,
    ].join("\n"),
  );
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
    env: { PATH: "/usr/bin:/bin", HOME: home.home },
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

test("devflow h2: a CLI whose init reports built-in tools is stopped", async () => {
  cloud.send(start);
  const done = await cloud.waitFor("turn.done");
  if (done.status === "ok") {
    throw new Error("devflow-hole h2: turn ran although its CLI reported built-in tools");
  }
  expect(done.status).toBe("error");
  expect(done.error?.code).toBe("cli_not_isolated");
});
