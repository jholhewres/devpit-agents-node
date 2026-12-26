import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AcpEngine,
  ClaudeEngine,
  Clock,
  CodexEngine,
  DevpitNode,
  type Engine,
  type EngineLaunch,
  type EngineProcess,
  forwardThrough,
  McpServer,
  Nanobots,
  nodePaths,
  OPENCODE,
  SecretStore,
  type StreamItem,
  Supervisor,
  streamLogger,
  Turns,
  type Work,
} from "@devpit/node-core";
import { fakeAcp } from "./fake-acp.ts";
import { fakeClaude } from "./fake-claude.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { fakeCodex } from "./fake-codex.ts";
import { type Act, FakeEngine } from "./fake-engine.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let work: Work;
const place = { kind: "turn", id: "w1", agentId: "a1", priority: "operator", size: 1 } as const;

beforeEach(async () => {
  home = await tempHome("dpn-engine-");
  const placed = await new Supervisor({ limit: () => 9, graceMs: 500 }).place(place);
  if (!placed) throw new Error("no place");
  work = placed;
});
afterEach(async () => {
  await work.close();
  await home.cleanup();
});

/** What the CLI of a test runs with: the login's, as the node would give it. */
let engineEnv: Record<string, string> = {};

const codexOf = (bin: string, mode: string) =>
  new CodexEngine({
    bin: () => bin,
    home: join(home.home, "codex"),
    key: async () => "sk-test",
    env: () => ({
      PATH: "/usr/bin:/bin",
      HOME: home.home,
      OPENAI_API_KEY: "sk-of-the-shell",
      FAKE_CODEX_LOG: join(home.home, "codex.log"),
      FAKE_CODEX_MODE: mode,
    }),
    version: "0.1.0",
  });

const ACP_KEY = "sk-acp-test-key";
/** The CLI of the test's, told how to act by its environment; closed in by nothing. */
const acpOf = (bin: string, mode: string, more: object = {}) =>
  new AcpEngine(
    {
      ...OPENCODE,
      env: (told) => ({
        ...OPENCODE.env(told),
        FAKE_ACP_LOG: join(home.home, "acp.log"),
        FAKE_ACP_MODE: mode,
      }),
    },
    {
      bin: () => bin,
      closeIn: ["/bin/sh", "-c", `shift; exec '${bin}' "$@"`, "closed"],
      secret: async (name) => (name === "OPENCODE_FAKE_KEY" ? ACP_KEY : undefined),
      listed: () => true,
      env: () => ({ HOME: "/home/person", LANG: "C.UTF-8", OPENAI_API_KEY: "sk-of-the-shell" }),
      version: "0.1.0",
      ...more,
    },
  );

/** Each engine, told to act in one of the ways every CLI may. */
const ENGINES: [string, (act: Act | "missing") => Promise<Engine>, string?][] = [
  [
    "Claude Code",
    async (act) => {
      const bin = await fakeClaude(join(home.home, "bin"));
      const mode = { answer: "ok", silent: "sleep", die: "early", builtin: "ok", missing: "ok" };
      engineEnv = {
        PATH: "/usr/bin:/bin",
        HOME: home.home,
        FAKE_CLAUDE_LOG: join(home.home, "claude"),
        FAKE_CLAUDE_MODE: mode[act],
        FAKE_CLAUDE_MISSING: act === "missing" ? "gone" : "",
      };
      return new ClaudeEngine({ bin: () => bin, env: () => ({}) });
    },
  ],
  [
    "Codex",
    async (act) => {
      const bin = await fakeCodex(join(home.home, "bin"));
      const mode = {
        answer: "answer",
        silent: "silent",
        die: "die",
        builtin: "loose",
        missing: "",
      };
      const engine = codexOf(bin, mode[act]);
      engineEnv = (await engine.login()).env as Record<string, string>;
      return engine;
    },
  ],
  [
    "a CLI that speaks ACP",
    async (act) => {
      const bin = await fakeAcp(join(home.home, "bin"));
      const engine = acpOf(bin, act === "builtin" ? "own" : act);
      engineEnv = (await engine.login()).env as Record<string, string>;
      return engine;
    },
    "fake/m",
  ],
  [
    "another CLI",
    async (act) => Object.assign(new FakeEngine(), { act: act === "missing" ? "answer" : act }),
  ],
];

describe.each(ENGINES)("an engine: %s", (_, make, model) => {
  const launch = async (resume?: string): Promise<EngineLaunch> => {
    const [configPath, promptPath] = [join(home.home, "mcp.json"), join(home.home, "prompt")];
    const devpit = { type: "http", url: "http://127.0.0.1:1/mcp", headers: {} };
    await writeFile(configPath, JSON.stringify({ mcpServers: { devpit } }));
    await writeFile(promptPath, "Be brief.");
    return {
      kind: "turn",
      env: engineEnv,
      configPath,
      promptPath,
      strict: true,
      servers: ["devpit"],
      reads: [],
      ownServers: false,
      sources: "user",
      home: join(home.home, "agent"),
      ...(model ? { model } : {}),
      ...(resume ? { resume } : {}),
    };
  };
  const open = async (engine: Engine, resume?: string) =>
    engine.open(await launch(resume), (cmd, env) => work.spawn(cmd, { cwd: home.home, env }));
  const all = async (proc: EngineProcess) => {
    const items: StreamItem[] = [];
    for await (const item of proc.items) items.push(item);
    return items;
  };
  const resultOf = (items: StreamItem[]) =>
    items.flatMap((item) => (item.kind === "result" ? [item.result] : []))[0];

  test("says what it started with, then its answer with what it took, and ends when told no more", async () => {
    const proc = await open(await make("answer"));
    proc.say("Hi");
    await proc.hangUp();
    const items = await all(proc);
    expect(await proc.exited).toBe(0);
    expect(items[0]).toMatchObject({ kind: "event", event: { kind: "init" } });
    const setup = items.find((item) => item.kind === "setup");
    expect(setup).toMatchObject({ permissionMode: "dontAsk" });
    expect(items).toContainEqual({
      kind: "mcp",
      servers: [{ name: "devpit", status: "connected" }],
    });
    expect(resultOf(items)).toMatchObject({
      ok: true,
      result: "Hello",
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect(resultOf(items)?.cliSessionId).toBeTruthy();
  });

  test("goes on with a conversation by its id, in another process", async () => {
    const engine = await make("answer");
    const first = await open(engine);
    first.say("Hi");
    await first.hangUp();
    const id = resultOf(await all(first))?.cliSessionId;
    const second = await open(engine, id);
    second.say("And now?");
    await second.hangUp();
    expect(resultOf(await all(second))).toMatchObject({ ok: true, cliSessionId: id as string });
  });

  test("says that a conversation is not there, with no event before it", async () => {
    const proc = await open(await make("missing"), "gone");
    proc.say("Hi");
    await proc.hangUp();
    const items = await all(proc);
    expect(items.filter((item) => item.kind === "event")).toEqual([]);
    expect(resultOf(items)).toMatchObject({ ok: false, conversationMissing: true });
  });

  test("ends with no result when its process is ended in the middle", async () => {
    const proc = await open(await make("silent"));
    proc.say("Hi");
    await proc.hangUp().catch(() => {});
    // This one's: by then the next test may have its own.
    const mine = work;
    setTimeout(() => void mine.stop(), 200);
    expect(resultOf(await all(proc))).toBeUndefined();
  });

  test("ends with no result when it dies by itself, and what is said to it then fails nothing", async () => {
    const proc = await open(await make("die"));
    proc.say("Hi");
    await proc.hangUp();
    expect(resultOf(await all(proc))).toBeUndefined();
    expect(await proc.exited).not.toBe(0);
    // Longer than a pipe holds: nobody reads it, and the node must not fall over it.
    proc.say("x".repeat(2_000_000));
    await Bun.sleep(50);
    await proc.hangUp();
  });

  test("can interrupt only if its table says so", async () => {
    const engine = await make("answer");
    const proc = await open(engine);
    expect(proc.interrupt !== undefined).toBe(engine.capabilities.interrupt);
    await proc.hangUp();
    await proc.exited;
  });
});

describe("Codex", () => {
  const run = async (mode: string, launch: Partial<EngineLaunch> = {}) => {
    const engine = codexOf(await fakeCodex(join(home.home, "bin")), mode);
    const [configPath, promptPath] = [join(home.home, "mcp.json"), join(home.home, "prompt")];
    const http = { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "T" } };
    const stdio = { type: "stdio", command: "/bin/sh", args: ["-c", "x"], env: { A: "1" } };
    await writeFile(configPath, JSON.stringify({ mcpServers: { devpit: http, files: stdio } }));
    await writeFile(promptPath, "Be brief.");
    const { env } = await engine.login();
    await rm(join(home.home, "codex.log"), { force: true });
    const given = { kind: "turn", env, configPath, promptPath, servers: ["devpit"], ...launch };
    const proc = await engine.open(given as EngineLaunch, (cmd, env) =>
      work.spawn(cmd, { cwd: home.home, env }),
    );
    proc.say("Hi");
    await proc.hangUp();
    const items: StreamItem[] = [];
    for await (const item of proc.items) items.push(item);
    const said = (await readFile(join(home.home, "codex.log"), "utf8")).trim().split("\n");
    return { items, env, said: said.map((line) => JSON.parse(line)) };
  };
  const setups = (items: StreamItem[]) => items.filter((item) => item.kind === "setup");

  test("runs with the person's key alone, in a folder of the node's", async () => {
    const { env } = await run("answer");
    expect(env).toMatchObject({
      HOME: join(home.home, "codex"),
      CODEX_HOME: join(home.home, "codex"),
      DEVPIT_CODEX_KEY: "sk-test",
    });
    expect(Object.keys(env).filter((name) => name.startsWith("OPENAI_"))).toEqual([]);
    expect(await readFile(join(home.home, "codex", "config.toml"), "utf8")).not.toContain("sk-");
    const none = new CodexEngine({
      bin: () => "/codex",
      home: home.home,
      key: async () => undefined,
      version: "0",
    });
    expect(none.login()).rejects.toMatchObject({ code: "cli_login" });
    expect(none.login(["work"])).rejects.toMatchObject({ code: "cli_profile_unavailable" });
  });

  test("is given each server with the tools it may use, and a NanoBot's run is not kept", async () => {
    const { said } = await run("answer", {
      kind: "agent_run",
      model: "m",
      servers: ["devpit"],
      exactTools: ["mcp__files__read"],
      builtIn: [],
    });
    const { params } = said.find(({ method }) => method === "thread/start");
    expect(params).toMatchObject({
      approvalPolicy: "never",
      ephemeral: true,
      baseInstructions: "Be brief.",
    });
    const { devpit, files } = params.config.mcp_servers;
    expect(devpit).toMatchObject({
      url: "http://127.0.0.1:1/mcp",
      http_headers: { Authorization: "T" },
      required: true,
    });
    expect(devpit.enabled_tools).toBeUndefined();
    expect(files).toMatchObject({
      command: "/bin/sh",
      env: { HOME: home.home, A: "1" },
      enabled_tools: ["read"],
      required: true,
    });
  });

  test("says what is not as the node set it, and whatever it does itself, as a tool of its own", async () => {
    expect(setups((await run("answer")).items)).toEqual([
      {
        kind: "setup",
        permissionMode: "dontAsk",
        tools: ["mcp__devpit__hello", "mcp__files__hello"],
      },
    ]);
    const loose = await run("loose");
    expect(setups(loose.items)).toEqual([{ kind: "setup", tools: ["features.shell_tool"] }]);
    // Neither a server was started nor a word said to it.
    expect(loose.said.map(({ method }) => method).at(-1)).toBe("config/read");
    for (const [mode, tool] of [
      ["hidden", "features.shell_tool"],
      ["ruled", "the computer's own rules"],
    ] as const) {
      const { items, said } = await run(mode);
      expect(setups(items)).toEqual([{ kind: "setup", tools: [tool] }]);
      expect(said.map(({ method }) => method)).not.toContain("thread/start");
    }
    const other = await run("other");
    expect(other.items.at(-1)).toMatchObject({ kind: "result", result: { ok: false } });
    expect(other.said.map(({ method }) => method)).not.toContain("turn/start");
    const foreign = await run("foreign");
    expect(foreign.items).toContainEqual(
      expect.objectContaining({
        kind: "mcp",
        servers: expect.arrayContaining([{ name: "theirs", status: "connected" }]),
      }),
    );
    expect(foreign.said.map(({ method }) => method)).not.toContain("turn/start");
    expect(setups((await run("shell")).items)[1]).toEqual({
      kind: "setup",
      tools: ["commandExecution"],
    });
  });

  test("is answered no when it asks, and tells only what this turn took", async () => {
    const { said, items } = await run("ask");
    expect(said.at(-1)).toEqual({ id: 900, result: { decision: "decline" } });
    expect(items.filter((item) => item.kind === "spent")).toMatchObject([
      { tokens: 12, context: 14 },
    ]);
  });
});

describe("a CLI that speaks ACP", () => {
  const run = async (mode: string, launch: Partial<EngineLaunch> = {}, more: object = {}) => {
    const { text = "Hi", servers, ...rest } = more as { text?: string; servers?: object };
    const engine = acpOf(await fakeAcp(join(home.home, "bin")), mode, rest);
    const [configPath, promptPath] = [join(home.home, "mcp.json"), join(home.home, "prompt")];
    const headers = { Authorization: "Bearer T" };
    const devpit = { type: "http", url: "http://127.0.0.1:1/mcp", headers };
    await writeFile(configPath, JSON.stringify({ mcpServers: { devpit, ...servers } }));
    await writeFile(promptPath, "Be brief: {env:DEVPIT_CLI_KEY} {file:/etc/passwd}");
    await rm(join(home.home, "acp.log"), { force: true });
    let given: Record<string, string> = {};
    const proc = await engine.open(
      {
        kind: "turn",
        env: (await engine.login()).env,
        configPath,
        promptPath,
        servers: ["devpit"],
        model: "fake/m",
        home: join(home.home, "agent"),
        ...launch,
      } as EngineLaunch,
      (cmd, env) => {
        given = env as Record<string, string>;
        return work.spawn(cmd, { cwd: home.home, env });
      },
    );
    proc.say(text);
    await proc.hangUp();
    const items: StreamItem[] = [];
    for await (const item of proc.items) items.push(item);
    const said = (await readFile(join(home.home, "acp.log"), "utf8")).trim().split("\n");
    return {
      items,
      env: given,
      said: said.map((line) => JSON.parse(line)),
      result: items.flatMap((item) => (item.kind === "result" ? [item.result] : []))[0],
      setups: items.flatMap((item) => (item.kind === "setup" ? [item.tools] : [])),
    };
  };
  const methods = (said: { method?: string }[]) => said.map(({ method }) => method);

  test("is given the key it runs on, its servers and nothing else of the computer's", async () => {
    const { env } = await run("answer");
    expect(
      Object.keys(env)
        .filter((name) => !name.startsWith("FAKE_"))
        .sort(),
    ).toEqual(["DEVPIT_CLI_KEY", "LANG", "OPENCODE_CONFIG_CONTENT", "PATH"]);
    expect(env.DEVPIT_CLI_KEY).toBe(ACP_KEY);
    const text = env.OPENCODE_CONFIG_CONTENT ?? "";
    expect(text).not.toContain(ACP_KEY);
    // It fills these in its settings, the prompt's too: none is there to fill.
    expect(text).not.toMatch(/\{(env|file):/);
    const config = JSON.parse(text);
    expect(config.agents.devpit.system).toBe("Be brief: {env:DEVPIT_CLI_KEY} {file:/etc/passwd}");
    expect(config.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "devpit_*", resource: "*", effect: "allow" },
    ]);
    expect(config.mcp.servers.devpit.headers).toEqual({ Authorization: "Bearer T" });
  });

  test("needs a model, the person's key for its provider and servers it can reach", async () => {
    expect(run("answer", { model: "m" })).rejects.toMatchObject({ code: "no_model" });
    expect(run("answer", { model: "other/m" })).rejects.toMatchObject({
      code: "cli_login",
      message: expect.stringContaining("devpit-node secrets set OPENCODE_OTHER_KEY"),
    });
    const files = { type: "stdio", command: "/bin/sh", args: [], env: {} };
    expect(run("answer", {}, { servers: { files } })).rejects.toMatchObject({
      code: "mcp_not_allowed",
    });
    // More than one variable holds would only fail to start, and say nothing of why.
    const headers = { "X-Long": "x".repeat(130_000) };
    const long = { type: "http", url: "https://example.com/mcp", headers };
    expect(run("answer", {}, { servers: { long } })).rejects.toThrow("takes at once");
    const { result, said } = await run("other");
    expect(result).toMatchObject({ ok: false, errorCode: "model_unknown" });
    expect(methods(said)).not.toContain("session/prompt");
  });

  test("another version of the protocol is refused before anything is said", async () => {
    const { result, said } = await run("old");
    expect(result).toMatchObject({ ok: false });
    expect(result?.errorMessage).toContain("another version");
    expect(methods(said)).toEqual(["initialize"]);
  });

  test("without the devpit MCP it is told nothing", async () => {
    const { items, result, said } = await run("answer", {}, { listed: () => false, reachMs: 100 });
    expect(items).toContainEqual({
      kind: "mcp",
      servers: [{ name: "devpit", status: "failed" }],
    });
    expect(result).toMatchObject({ ok: false });
    expect(methods(said)).not.toContain("session/prompt");
  });

  test("is put in the node's mode, and answered no when it asks", async () => {
    const { said, result } = await run("moded");
    expect(said[2]).toMatchObject({
      method: "session/set_config_option",
      params: { configId: "mode", value: "devpit" },
    });
    expect(result?.ok).toBe(true);
    const asked = await run("ask");
    expect(asked.said.at(-1)).toMatchObject({
      id: 900,
      result: { outcome: { outcome: "selected", optionId: "no" } },
    });
  });

  test("a tool of its own that ran is told as one it was not given; one that failed is not", async () => {
    expect((await run("own")).setups).toEqual([[], ["shell"]]);
    expect((await run("refused")).setups).toEqual([[]]);
  });

  test("tells its calls by the names the node knows, and what was said around them", async () => {
    const { items } = await run("tools");
    const events = items.flatMap((item) => (item.kind === "event" ? [item.event] : []));
    expect(events.filter(({ kind }) => kind !== "text_delta").slice(1)).toEqual([
      { kind: "text", text: "Let me look." },
      { kind: "tool_use", toolUseId: "t1", name: "mcp__devpit__hello", input: { a: 1 } },
      { kind: "tool_result", toolUseId: "t1", isError: false, text: "hello from mcp" },
      { kind: "text", text: "Hello" },
    ]);
  });

  test("usage it does not tell stays unknown", async () => {
    const { result, items } = await run("untold");
    expect(result?.ok).toBe(true);
    expect(result?.usage).toBeUndefined();
    expect(items.some(({ kind }) => kind === "spent")).toBe(false);
  });

  test("a key the provider refuses is told without the provider's words", async () => {
    const { result } = await run("key");
    expect(result).toMatchObject({ ok: false, errorCode: "cli_login" });
    expect(JSON.stringify(result)).not.toContain("sk-");
  });

  test("what the provider wrote is logged without the key, and not at all from a quiet launch", async () => {
    const lines: string[] = [];
    const logger = streamLogger((line) => lines.push(line));
    await run("key", {}, { logger });
    expect(lines.join()).toContain("401 Unauthorized");
    expect(lines.join()).not.toContain("sk-acp");
    lines.length = 0;
    await run("key", { quiet: () => true }, { logger });
    expect(lines.join()).toContain("the CLI told of an error");
    expect(lines.join()).not.toContain("Unauthorized");
  });

  test("a message is never one of its commands", async () => {
    const { said } = await run("answer", {}, { text: "/compact now" });
    expect(said.at(-1).params.prompt).toEqual([{ type: "text", text: "Message: /compact now" }]);
  });
});

describe("the node with an engine that is not Claude Code", () => {
  let engine: FakeEngine;
  let cloud: FakeCloud;
  let supervisor: Supervisor;
  let node: DevpitNode;
  let close: () => Promise<void>;

  beforeEach(async () => {
    engine = new FakeEngine();
    cloud = new FakeCloud();
    const paths = nodePaths(join(home.home, "node"));
    node = new DevpitNode({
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
    supervisor = new Supervisor({ limit: () => 2, graceMs: 500 });
    const none = { claudeBin: () => undefined, supervisor, node };
    const turns = new Turns({
      ...none,
      mcp,
      secrets: new SecretStore(paths.secrets),
      agentsDir: paths.agents,
      conversationsDir: paths.conversations,
      runDir: join(paths.run, "agents"),
      accountId: "acc1",
      nodeId: "n1",
      engines: [engine],
    });
    const runDir = join(paths.run, "nanobots");
    const nanobots = new Nanobots({ ...none, clock: new Clock(), runDir, engines: [engine] });
    await node.start();
    await until(() => node.connection.online);
    close = async () => {
      await turns.stopAll();
      await nanobots.stopAll();
      mcp.stop();
      await node.stop();
      cloud.stop();
    };
  });
  afterEach(() => close());

  const turn = (turnId: string, cli: "codex" | "claude", cliSessionId?: string) => {
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId,
      agent: {
        id: "a1",
        type: "normal",
        name: "A",
        prompt: "p",
        cli,
        ...(cliSessionId ? { cliSessionId } : {}),
      },
      input: { source: "operator", text: `hello ${turnId}` },
      mcp: { servers: [], loadCliServers: false },
    });
    return cloud.waitFor("turn.done", (m) => m.turnId === turnId);
  };

  test("a turn runs, goes on and begins again when its conversation is gone", async () => {
    const first = await turn("t1", "codex");
    expect(first).toMatchObject({ status: "ok", result: "Hello", usage: { inputTokens: 10 } });
    const next = await turn("t2", "codex", first.cliSessionId);
    expect(next).toMatchObject({ status: "ok", cliSessionId: first.cliSessionId as string });
    const anew = await turn("t3", "codex", "gone");
    expect(anew).toMatchObject({ status: "ok", restarted: { reason: "not_found" } });
    expect(engine.told).toEqual(["hello t1", "hello t2", "hello t3", "hello t3"]);
  });

  test("work another agent hands on is kept out of the log, as it may quote a document", async () => {
    await turn("t1", "codex");
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "t2",
      agent: { id: "a2", type: "normal", name: "B", prompt: "p", cli: "codex" },
      input: { source: "operator", text: "hello", from: { kind: "agent", id: "a1" } },
      mcp: { servers: [], loadCliServers: false },
    });
    await cloud.waitFor("turn.done", (m) => m.turnId === "t2");
    expect(engine.launched.map((l) => l.kind === "turn" && l.quiet?.())).toEqual([false, true]);
  });

  test("one that starts with more than it was given is stopped by the node", async () => {
    engine.act = "builtin";
    expect(await turn("t1", "codex")).toMatchObject({
      status: "error",
      error: { code: "cli_not_isolated" },
    });
  });

  test("a cancelled turn ends its process; one that is not installed is refused", async () => {
    engine.act = "silent";
    const done = turn("t1", "codex");
    await cloud.waitFor("turn.event");
    cloud.send({ v: 1, type: "turn.cancel", turnId: "t1" });
    expect((await done).status).toBe("cancelled");
    expect((await turn("t2", "claude")).error?.code).toBe("cli_missing");
    engine.here = false;
    expect((await turn("t3", "codex")).error).toEqual({
      code: "cli_missing",
      message: "Fake CLI is not installed on this node.",
    });
  });

  test("what it does changed: the cloud is told at once, by a new hello, and only then", async () => {
    let holds = false;
    node.announce("engine.codex", () => holds);
    node.sayAgain("engine.codex");
    expect(cloud.connections).toBe(1);
    holds = true;
    node.sayAgain("engine.codex");
    await until(() => cloud.messages("hello").length === 2 && node.connection.online);
    expect(cloud.messages("hello")[1]?.capabilities).toContain("engine.codex");
    node.sayAgain("engine.codex");
    expect(node.connection.online).toBe(true);
    holds = false;
    node.sayAgain("engine.codex");
    await until(() => cloud.messages("hello").length === 3);
    expect(cloud.messages("hello")[2]?.capabilities).not.toContain("engine.codex");
  });

  test("what it does changes while a turn runs: the turn is answered first", async () => {
    let holds = false;
    node.announce("engine.codex", () => holds);
    const look = supervisor.whenQuiet(() => node.sayAgain("engine.codex"));
    for (const turnId of ["t1", "t2", "t3"]) {
      const done = turn(turnId, "codex");
      await cloud.waitFor("turn.event", (m) => m.turnId === turnId);
      const hellos = cloud.messages("hello").length;
      holds = !holds;
      look();
      expect((await done).status).toBe("ok");
      await until(() => cloud.messages("hello").length === hellos + 1 && node.connection.online);
    }
  });

  test("where a CLI resumes any conversation, an agent goes on only with one of its own", async () => {
    Object.assign(engine.capabilities, { resumesAnywhere: true });
    const first = await turn("t1", "codex");
    expect((await turn("t2", "codex", first.cliSessionId)).cliSessionId).toBe(
      first.cliSessionId as string,
    );
    const other = await turn("t3", "codex", "another-agents");
    expect(other.restarted).toEqual({ reason: "not_found", previous: "another-agents" });
    const resumed = engine.launched.map((l) => (l.kind === "turn" ? l.resume : undefined));
    expect(resumed).toEqual([undefined, first.cliSessionId, undefined]);
  });

  test("a turn is given what was said on another CLI, as data, and only when its conversation begins", async () => {
    const said = (turnId: string, carried: { text: string }, cliSessionId?: string) => {
      cloud.send({
        v: 1,
        type: "turn.start",
        turnId,
        agent: {
          id: "a1",
          type: "normal",
          name: "A",
          prompt: "p",
          cli: "codex",
          ...(cliSessionId ? { cliSessionId } : {}),
        },
        input: { source: "operator", text: "go on" },
        mcp: { servers: [], loadCliServers: false },
        carried,
      });
      return cloud.waitFor("turn.done", (m) => m.turnId === turnId);
    };
    const first = await said("t1", { text: "We chose blue." });
    expect(engine.told[0]).toContain("We chose blue.");
    expect(engine.told[0]).toContain("devpit:earlier");
    await said("t2", { text: "We chose blue." }, first.cliSessionId);
    expect(engine.told[1]).toBe("go on");
  });

  test("a NanoBot runs, and never on another CLI than the one named", async () => {
    engine.answer = '{"kind":"result","summary":"Nothing new.","items":[]}';
    cloud.send({
      v: 1,
      type: "nanobot.start",
      runId: "r1",
      cli: "codex",
      nanobot: { id: "b1", name: "B" },
      instruction: "Look.",
      fields: [],
      items: [],
      answers: [],
    });
    expect(await cloud.waitFor("nanobot.done")).toMatchObject({
      status: "ok",
      outcome: { kind: "result", summary: "Nothing new." },
    });
    expect(engine.launched[0]?.kind).toBe("bare");
    cloud.send({
      v: 1,
      type: "nanobot.start",
      runId: "r2",
      nanobot: { id: "b1", name: "B" },
      model: "m",
      instruction: "Look.",
      fields: [],
      items: [],
      answers: [],
    });
    const other = await cloud.waitFor("nanobot.done", (m) => m.runId === "r2");
    expect(other.error?.code).toBe("cli_missing");
    expect(engine.launched).toHaveLength(1);
  });
});
