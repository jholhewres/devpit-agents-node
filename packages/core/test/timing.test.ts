import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  streamLogger,
  Turns,
} from "@devpit/node-core";
import { parseStreamLine } from "../src/claude/stream.ts";
import { type LogFields, silentLogger } from "../src/logger.ts";
import { Timing } from "../src/timing.ts";
import { fakeBin } from "./fake-bin.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

const INIT = `{"type":"system","subtype":"init","session_id":"s1","model":"m","permissionMode":"dontAsk","tools":[],"mcp_servers":[{"name":"devpit","status":"connected"}]}`;
const SAID = `{"type":"assistant","message":{"id":"m1","usage":{"input_tokens":3,"cache_read_input_tokens":900,"cache_creation_input_tokens":40,"output_tokens":5},"content":[{"type":"text","text":"private words"}]}}`;
const RESULT = `{"type":"result","subtype":"success","is_error":false,"result":"private words","session_id":"s1","usage":{"input_tokens":3,"cache_read_input_tokens":900,"cache_creation_input_tokens":40,"output_tokens":7}}`;

test("each part of the time and of the tokens is told, and of two starts the newest", () => {
  let at = 0;
  const told: LogFields[] = [];
  const timing = new Timing(() => at);
  const hear = (line: string) => {
    for (const item of parseStreamLine(line)) timing.hear(item);
  };
  at = 10;
  timing.placed();
  at = 15;
  timing.spawning();
  at = 90;
  hear(INIT);
  at = 100;
  timing.spawning();
  at = 130;
  hear(INIT);
  at = 170;
  hear(SAID);
  hear(SAID);
  hear(RESULT);
  at = 200;
  timing.tell({ ...silentLogger, info: (_, fields) => told.push(fields ?? {}) }, { of: "x" });
  expect(told).toEqual([
    {
      of: "x",
      queueMs: 10,
      prepareMs: 90,
      openMs: 30,
      firstTextMs: 40,
      totalMs: 200,
      inputTokens: 3,
      cacheReadTokens: 900,
      cacheWriteTokens: 40,
      outputTokens: 7,
      modelCalls: 1,
      contextFirst: 943,
      contextLast: 943,
    },
  ]);
});

test("the compaction is told apart, with why", () => {
  let at = 0;
  const timing = new Timing(() => at);
  timing.placed();
  timing.compacting(40.4, "tools");
  at = 50;
  timing.spawning();
  expect(timing.measured()).toEqual({
    queueMs: 0,
    prepareMs: 50,
    compactMs: 40,
    compacted: "tools",
    totalMs: 50,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    modelCalls: 0,
  });
});

test("what never had a place is not measured", () => {
  const told: string[] = [];
  expect(new Timing().measured()).toBeUndefined();
  new Timing().tell({ ...silentLogger, info: (m) => told.push(m) }, {});
  expect(told).toEqual([]);
});

let home: Awaited<ReturnType<typeof tempHome>>;
let stop: () => Promise<void>;
let cloud: FakeCloud;
let logged: string[];

beforeEach(async () => {
  home = await tempHome();
  logged = [];
  cloud = new FakeCloud();
  const bin = await fakeBin(
    join(home.home, "bin"),
    "claude",
    `cat > /dev/null\n${[INIT, SAID, RESULT].map((l) => `echo '${l}'`).join("\n")}`,
  );
  const paths = nodePaths(join(home.home, "node"));
  const node = new DevpitNode({
    paths,
    credentials: {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "x",
    },
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  const mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  const turns = new Turns({
    node,
    mcp,
    secrets: new SecretStore(paths.secrets),
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
    logger: streamLogger((line) => logged.push(line)),
    env: { PATH: "/usr/bin:/bin", HOME: home.home },
  });
  stop = async () => {
    await turns.stopAll();
    mcp.stop();
    await node.stop();
    cloud.stop();
    await home.cleanup();
  };
  await node.start();
  await until(() => node.connection.online);
});
afterEach(() => stop());

test("a turn tells its numbers to the cloud and the log, and nothing of what was said or where", async () => {
  cloud.send({
    v: 1,
    type: "turn.start",
    turnId: "t1",
    agent: { id: "a1", type: "assistant", name: "Secret name", prompt: "secret", cli: "claude" },
    input: { source: "operator", text: "private question" },
    mcp: { servers: [], loadCliServers: false },
  });
  const done = await cloud.waitFor("turn.done");
  expect(done.status).toBe("ok");
  expect(done.measured).toEqual({
    queueMs: expect.any(Number),
    prepareMs: expect.any(Number),
    openMs: expect.any(Number),
    firstTextMs: expect.any(Number),
    totalMs: expect.any(Number),
    cacheReadTokens: 900,
    cacheWriteTokens: 40,
    modelCalls: 1,
    contextFirst: 943,
    contextLast: 943,
  });
  const lines = logged.filter((line) => line.includes(" measured "));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(
    / info measured turnId="t1" of="assistant"( \w+Ms=\d+){5} inputTokens=3 cacheReadTokens=900 cacheWriteTokens=40 outputTokens=7 modelCalls=1 contextFirst=943 contextLast=943$/,
  );
});
