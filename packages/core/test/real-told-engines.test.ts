import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AcpEngine,
  type AcpManifest,
  CodexEngine,
  DevpitNode,
  type Engine,
  forwardThrough,
  McpCommands,
  McpServer,
  nodePaths,
  OPENCODE,
  SecretStore,
  streamLogger,
  Turns,
} from "@devpit/node-core";
import { FakeCloud, until } from "./fake-cloud.ts";
import { FakeOpenAi } from "./fake-openai.ts";
import { tempHome } from "./helpers.ts";

/**
 * What the cloud is told of a turn's tools on the real Codex and the real OpenCode, with a
 * model of the test's and no account: run it on each new version of either. Runs only with
 * DEVPIT_TEST_REAL_CODEX=1, or DEVPIT_TEST_REAL_OPENCODE=<its program>.
 */
const codex = process.env.DEVPIT_TEST_REAL_CODEX === "1" ? Bun.which("codex") : null;
const openCode = process.env.DEVPIT_TEST_REAL_OPENCODE;
const MARK = "canary-4417";
const MAIN = resolve(import.meta.dir, "../../../apps/daemon/src/main.ts");

type Step = { server: string; tool: string; args: object };
/** The node's own tool, one of another server, and one of its own that fails. */
const STEPS: Step[] = [
  { server: "devpit", tool: "agents_list", args: {} },
  { server: "notes", tool: "getNote", args: { q: MARK } },
  { server: "devpit", tool: "task_get", args: { taskId: "of-the-node" } },
];

/** An MCP server of another's: it answers the mark, and keeps what it ran. */
function notes(ran: string[]) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      // biome-ignore lint/suspicious/noExplicitAny: an MCP request
      const { id, method, params } = (await req.json()) as any;
      if (id === undefined) return new Response(null, { status: 202 });
      if (method === "tools/call") ran.push(params.name);
      const inputSchema = { type: "object", properties: { q: { type: "string" } } };
      const result =
        method === "initialize"
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "notes", version: "1" },
            }
          : method === "tools/list"
            ? { tools: [{ name: "getNote", description: "Gets a note", inputSchema }] }
            : { content: [{ type: "text", text: `${MARK} of notes` }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
}

/** A chat model that makes the calls of `STEPS`, one an answer, and then says "Done.". */
function chatModel() {
  let next = 0;
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(req) {
      const { tools } = (await req.json()) as { tools?: unknown[] };
      const step = tools?.length ? STEPS[next++] : undefined;
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({
          id: "c",
          object: "chat.completion.chunk",
          created: 1,
          model: "m",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish
            ? { usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }
            : {}),
        })}\n\n`;
      const call = step && {
        index: 0,
        id: `t${next}`,
        type: "function",
        function: { name: `${step.server}_${step.tool}`, arguments: JSON.stringify(step.args) },
      };
      const said = call
        ? chunk({ role: "assistant", tool_calls: [call] }, null) + chunk({}, "tool_calls")
        : chunk({ role: "assistant", content: "Done." }, null) + chunk({}, "stop");
      return new Response(`${said}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
}

type Made = { engine: Engine; model: string; stop: () => unknown };

async function told(cli: "codex" | "opencode", make: (home: string, mcp: McpServer) => Made) {
  const home = await tempHome("dpn-told-");
  const cloud = new FakeCloud();
  const ran: string[] = [];
  const other = notes(ran);
  const origin = `http://127.0.0.1:${other.port}`;
  const paths = nodePaths(join(home.home, "node"));
  const logged: string[] = [];
  const logger = streamLogger((line) => logged.push(line), "debug");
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
    defaultName: "test",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
    logger,
  });
  const mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0", logger });
  mcp.start();
  const commands = new McpCommands(paths.mcpCommands);
  await commands.allowOrigin(origin);
  const made = make(home.home, mcp);
  const turns = new Turns({
    node,
    mcp,
    secrets: new SecretStore(paths.secrets),
    commands,
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => undefined,
    engines: [made.engine],
    env: { PATH: process.env.PATH, HOME: home.home },
    logger,
  });
  const answers = setInterval(() => {
    for (const { id, tool } of cloud.messages("tool.call").splice(answered)) {
      answered++;
      const ok = tool === "agents_list";
      const text = ok ? "the node's own answer" : "no such task";
      cloud.send({
        v: 1,
        type: "tool.result",
        re: id,
        ok,
        content: [{ type: "text", text }],
        data: false,
      });
    }
  }, 20);
  let answered = 0;
  try {
    await node.start();
    await until(() => node.connection.online);
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "told1",
      taskId: "task1",
      agent: {
        id: "ag1",
        type: "assistant",
        name: "Main",
        prompt: "Be brief.",
        cli,
        model: made.model,
      },
      input: { source: "operator", text: "Go." },
      mcp: {
        servers: [{ name: "notes", transport: "http", url: `${origin}/mcp`, headers: {} }],
        loadCliServers: false,
      },
    });
    const done = await cloud.waitFor("turn.done", () => true, 90_000);
    const events = cloud.messages("turn.event").map((m) => m.event);
    if (process.env.DEVPIT_TEST_TELL)
      appendFileSync(
        process.env.DEVPIT_TEST_TELL,
        `${JSON.stringify({ cli, done, ran, events, logged }, null, 1)}\n`,
      );
    expect(done.status).toBe("ok");
    const step = (name: string) => {
      const use = events.find((e) => e.kind === "tool_use" && e.name === name);
      const id = use?.kind === "tool_use" ? use.toolUseId : "";
      return [use, events.find((e) => e.kind === "tool_result" && e.toolUseId === id)];
    };
    expect(step("mcp__devpit__agents_list")[1]).toMatchObject({
      isError: false,
      text: expect.stringContaining("the node's own answer"),
    });
    expect(step("mcp__devpit__task_get")).toMatchObject([
      { input: { taskId: "of-the-node" } },
      { text: expect.stringContaining("no such task") },
    ]);
    expect(ran).toEqual(["getNote"]);
    expect(step("mcp__notes__getNote")).toMatchObject([
      { input: {} },
      { isError: false, text: "" },
    ]);
    expect(cloud.raw.join("\n")).not.toContain(MARK);
    expect(logged.join("\n")).not.toContain(MARK);
  } finally {
    clearInterval(answers);
    await turns.stopAll();
    mcp.stop();
    await node.stop();
    cloud.stop();
    other.stop(true);
    made.stop();
    await home.cleanup();
  }
}

test.if(codex !== null)(
  "on Codex, only what the node's own tools were given and gave is told",
  () =>
    told("codex", (home) => {
      const api = new FakeOpenAi();
      api.calls = STEPS.map(({ server, tool, args }) => ({
        type: "function_call",
        name: tool,
        namespace: `mcp__${server}`,
        arguments: JSON.stringify(args),
      }));
      const engine = new CodexEngine({
        bin: () => codex ?? undefined,
        home: join(home, "codex"),
        key: async () => "sk-test",
        env: () => ({ PATH: process.env.PATH, HOME: home }),
        version: "0.0.0",
        baseUrl: api.url,
      });
      return { engine, model: "gpt-5.5", stop: api.stop };
    }),
  120_000,
);

test.if(Boolean(openCode))(
  "on OpenCode, only what the node's own tools were given and gave is told",
  () =>
    told("opencode", (home, mcp) => {
      const model = chatModel();
      const manifest: AcpManifest = {
        ...OPENCODE,
        // The node's own settings, with a provider that answers on this computer.
        env: (given) => {
          const { OPENCODE_CONFIG_CONTENT = "", ...rest } = OPENCODE.env(given);
          const config = JSON.parse(OPENCODE_CONFIG_CONTENT);
          config.providers.fake = {
            ...config.providers.fake,
            package: "@ai-sdk/openai-compatible",
            settings: { baseURL: `${model.url}v1` },
            models: { m: { name: "m", limit: { context: 100_000, output: 4000 } } },
          };
          return { ...rest, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
        },
      };
      const engine = new AcpEngine(manifest, {
        bin: () => openCode,
        closeIn: [process.execPath, MAIN, "closed-cli"],
        secret: async () => "sk-test",
        listed: mcp.listed,
        env: () => ({ HOME: home, LANG: "C.UTF-8" }),
        version: "0.0.0",
      });
      return { engine, model: "fake/m", stop: () => model.stop(true) };
    }),
  120_000,
);
