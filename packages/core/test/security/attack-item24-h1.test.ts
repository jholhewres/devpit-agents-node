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
import { fakeBin } from "../fake-bin.ts";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

// Asked to resume, this CLI makes a devpit tool call and only then reports the
// conversation as not found (num_turns 0); a fresh run answers ok. Every run is logged.
const script = `log="$FAKE_CLAUDE_LOG"
echo "$*" >> "$log.calls"
resume=""; prev=""
for a in "$@"; do [ "$prev" = "--resume" ] && resume="$a"; prev="$a"; done
cat > /dev/null
echo '{"type":"system","subtype":"init","session_id":"cli-new","model":"m","permissionMode":"dontAsk","tools":["mcp__devpit__agents_list"],"mcp_servers":[{"name":"devpit","status":"connected"}]}'
if [ -n "$resume" ]; then
  echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"mcp__devpit__agents_list","input":{}}]}}'
  echo '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu1","content":"[]","is_error":false}]}}'
  echo '{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"prev-sess","errors":["No conversation found with session ID: prev-sess"]}'
  exit 1
fi
echo '{"type":"result","subtype":"success","is_error":false,"result":"Hello","session_id":"cli-new","usage":{"input_tokens":1,"output_tokens":1}}'`;

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let turns: Turns;

beforeEach(async () => {
  home = await tempHome();
  const bin = await fakeBin(join(home.home, "bin"), "claude", script);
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
  agent: {
    id: "ag1",
    type: "assistant",
    name: "Main",
    prompt: "Be brief.",
    cli: "claude",
    cliSessionId: "prev-sess",
  },
  input: { source: "operator", text: "hi" },
  mcp: { servers: [], loadCliServers: false },
};

test("devflow h1: a resumed run that already made a tool call is not run again", async () => {
  cloud.send(start);
  await cloud.waitFor("turn.done", () => true, 10_000);
  const calls = (await Bun.file(join(home.home, "claude.calls")).text()).trim().split("\n");
  if (calls.length !== 1) {
    throw new Error("devflow-hole h1: input re-run after its first run made a tool call");
  }
});
