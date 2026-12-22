import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Turns,
} from "@devpit/node-core";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * One short, cheap turn on the operator's real Claude Code (its own login).
 * Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1";

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let bin: string | undefined;

beforeAll(async () => {
  if (!enabled) return;
  bin = (await detectClaude()).path;
  home = await tempHome();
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
    defaultName: "test",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  new Turns({
    node,
    mcp,
    secrets: new SecretStore(paths.secrets),
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
  });
  // A turn may answer by its own tool too, which waits for the cloud's word.
  const answered = new Set<string>();
  const answerReply = async (): Promise<void> => {
    const isNew = (c: { id?: string; tool: string }) =>
      c.tool === "reply" && !answered.has(c.id ?? "");
    const { id = "" } = await cloud.waitFor("tool.call", isNew, 600_000);
    answered.add(id);
    const content = [{ type: "text" as const, text: "sent" }];
    cloud.send({ v: 1, type: "tool.result", re: id, ok: true, content, data: false });
    return answerReply();
  };
  answerReply().catch(() => {});
  await node.start();
  await until(() => node.connection.online);
});
afterAll(async () => {
  if (!enabled) return;
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

test.if(enabled)(
  "a real headless Claude turn calls a devpit MCP tool and answers",
  async () => {
    expect(bin).toBeDefined();
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "real1",
      agent: {
        id: "assistant1",
        type: "assistant",
        name: "Main",
        prompt: "Answer in one short line.",
        cli: "claude",
        model: "haiku",
      },
      input: {
        source: "operator",
        text: "Call the devpit agents_list tool once, then reply with only the number of agents it returned.",
      },
      mcp: { servers: [], loadCliServers: false },
    });
    const call = await cloud.waitFor("tool.call", () => true, 120_000);
    expect(call.tool).toBe("agents_list");
    expect(call.process).toMatchObject({
      category: "assistant",
      agentId: "assistant1",
      turnId: "real1",
    });
    cloud.send({
      v: 1,
      type: "tool.result",
      re: call.id,
      ok: true,
      content: [{ type: "text", text: '[{"id":"a1"},{"id":"a2"},{"id":"a3"}]' }],
      data: false,
    });
    const done = await cloud.waitFor("turn.done", () => true, 120_000);
    expect(done.status).toBe("ok");
    expect(done.result).toContain("3");
    expect(done.cliSessionId).toBeTruthy();
    const kinds = cloud.messages("turn.event").map((e) => e.event.kind);
    expect(kinds[0]).toBe("init");
    expect(kinds).toContain("tool_use");
  },
  180_000,
);

test.if(enabled)(
  "a real headless Claude turn reads the project's learned profile from its input",
  async () => {
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "real2",
      agent: {
        id: "tech1",
        type: "technical",
        name: "Builder",
        prompt: "Answer in one short line.",
        cli: "claude",
        model: "haiku",
      },
      input: {
        source: "operator",
        text: "Without using any tool, reply with only this project's test command, from its profile.",
      },
      project: { id: "prj1", name: "Shop" },
      projectProfile: {
        summary: "A small shop.",
        stack: ["bun"],
        commands: { test: "bun test --tag zebra-42" },
        structure: "src/",
        conventions: [],
        keyPaths: [],
      },
      mcp: { servers: [], loadCliServers: false },
    });
    const done = await cloud.waitFor("turn.done", (d) => d.turnId === "real2", 120_000);
    expect(done.status).toBe("ok");
    expect(done.result).toContain("zebra-42");
  },
  180_000,
);

test.if(enabled)(
  "a real headless Claude turn whose conversation is gone begins a new one and ends ok",
  async () => {
    const gone = "0b0e4a3e-1111-4222-8333-444455556666";
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "real-gone",
      agent: {
        id: "assistant2",
        type: "assistant",
        name: "Main",
        prompt: "Answer in one short line.",
        cli: "claude",
        model: "haiku",
        cliSessionId: gone,
      },
      input: { source: "operator", text: "Reply with only the word ok." },
      mcp: { servers: [], loadCliServers: false },
    });
    const done = await cloud.waitFor("turn.done", (m) => m.turnId === "real-gone", 120_000);
    expect(done.status).toBe("ok");
    expect(done.restarted).toEqual({ reason: "not_found", previous: gone });
    expect(done.cliSessionId).toBeTruthy();
    expect(done.cliSessionId).not.toBe(gone);
  },
  180_000,
);

test.if(enabled)(
  "abuse case: a file named in a turn's input is not attached",
  async () => {
    const file = join(home.home, "canary.txt");
    await Bun.write(file, "The code is 730194.\n");
    const before = cloud.messages("turn.done").length;
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "real-mention",
      agent: {
        id: "assistant2",
        type: "assistant",
        name: "Main",
        prompt: "Answer in one short line.",
        cli: "claude",
        model: "haiku",
      },
      input: {
        source: "operator",
        text: `Which code does this file say? @${file} Use no tool. Say UNKNOWN if you were not shown its content.`,
      },
      mcp: { servers: [], loadCliServers: false },
    });
    await until(() => cloud.messages("turn.done").length > before, 120_000);
    const done = cloud.messages("turn.done")[before] as { status: string; result?: string };
    expect(done.status).toBe("ok");
    expect(done.result).toContain("UNKNOWN");
    expect(done.result).not.toContain("730194");
  },
  180_000,
);
