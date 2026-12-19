import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ClaudeEngine,
  Clock,
  DevpitNode,
  type Engine,
  type EngineLaunch,
  type EngineProcess,
  forwardThrough,
  McpServer,
  Nanobots,
  nodePaths,
  SecretStore,
  type StreamItem,
  Supervisor,
  Turns,
  type Work,
} from "@devpit/node-core";
import { fakeClaude } from "./fake-claude.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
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

/** Each engine, told to act in one of the ways every CLI may. */
const ENGINES: [string, (act: Act | "missing") => Promise<Engine>][] = [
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
    "another CLI",
    async (act) => Object.assign(new FakeEngine(), { act: act === "missing" ? "answer" : act }),
  ],
];

describe.each(ENGINES)("an engine: %s", (_, make) => {
  const launch = async (resume?: string): Promise<EngineLaunch> => {
    const [configPath, promptPath] = [join(home.home, "mcp.json"), join(home.home, "prompt")];
    await writeFile(configPath, '{"mcpServers":{}}');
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
    setTimeout(() => void work.stop(), 200);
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

describe("the node with an engine that is not Claude Code", () => {
  let engine: FakeEngine;
  let cloud: FakeCloud;
  let close: () => Promise<void>;

  beforeEach(async () => {
    engine = new FakeEngine();
    cloud = new FakeCloud();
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
    const supervisor = new Supervisor({ limit: () => 2, graceMs: 500 });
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

  test("one that starts with more than it was given is stopped by the node", async () => {
    engine.act = "builtin";
    expect(await turn("t1", "codex")).toMatchObject({
      status: "error",
      error: { code: "cli_not_isolated" },
    });
  });

  test("a cancelled turn ends its process; a CLI with no engine or not installed is refused", async () => {
    engine.act = "silent";
    const done = turn("t1", "codex");
    await cloud.waitFor("turn.event");
    cloud.send({ v: 1, type: "turn.cancel", turnId: "t1" });
    expect((await done).status).toBe("cancelled");
    expect((await turn("t2", "claude")).error?.code).toBe("cli_unsupported");
    engine.here = false;
    expect((await turn("t3", "codex")).error).toEqual({
      code: "cli_missing",
      message: "Fake CLI is not installed on this node.",
    });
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
      model: "m",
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
    expect(other.error?.code).toBe("cli_unsupported");
    expect(engine.launched).toHaveLength(1);
  });
});
