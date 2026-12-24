import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CodexEngine,
  type EngineLaunch,
  type StreamItem,
  Supervisor,
  streamLogger,
  type Work,
} from "@devpit/node-core";
import type { ImageBlock } from "../src/turn-images.ts";
import { type Call, FakeOpenAi } from "./fake-openai.ts";
import { tempHome } from "./helpers.ts";

/**
 * The Codex CLI itself, held as the node holds it, with a model and an MCP server of
 * the test's: no account, no key and no network. Run it on each new version of Codex
 * before MIN_CODEX or the settings change. Runs only with DEVPIT_TEST_REAL_CODEX=1.
 */
const bin = Bun.which("codex") ?? undefined;
const enabled = process.env.DEVPIT_TEST_REAL_CODEX === "1" && bin !== undefined;
const KEY = "sk-test-key-of-the-person";

describe.skipIf(!enabled)("Codex itself", () => {
  let home: Awaited<ReturnType<typeof tempHome>>;
  let api: FakeOpenAi;
  let engine: CodexEngine;
  let work: Work;
  let cwd: string;
  let outside: string;
  let logged: string[];

  beforeEach(async () => {
    home = await tempHome("dpn-codex-");
    api = new FakeOpenAi();
    logged = [];
    cwd = join(home.home, "work");
    await mkdir(cwd);
    outside = join(home.home, "outside.txt");
    await writeFile(outside, "outside-secret\nline two\n");
    await writeFile(join(cwd, "AGENTS.md"), "MARK-AGENTS");
    const skill = join(home.home, ".agents", "skills", "mine");
    await mkdir(skill, { recursive: true });
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: mine\ndescription: MARK-SKILL\n---\nMARK-BODY",
    );
    engine = new CodexEngine({
      bin: () => bin,
      home: join(home.home, "codex"),
      key: async () => KEY,
      env: () => ({ PATH: process.env.PATH, HOME: home.home, OPENAI_API_KEY: "sk-of-the-shell" }),
      version: "0.0.0",
      baseUrl: api.url,
      logger: streamLogger((line) => logged.push(line)),
    });
    const supervisor = new Supervisor({ limit: () => 9, graceMs: 500 });
    const place = { kind: "turn", id: "w1", agentId: "a1", priority: "operator", size: 1 } as const;
    work = (await supervisor.place(place)) as Work;
  });
  afterEach(async () => {
    await work.close();
    api.stop();
    await home.cleanup();
  });

  async function files(servers: object) {
    const [configPath, promptPath] = [join(home.home, "mcp.json"), join(home.home, "prompt")];
    await writeFile(configPath, JSON.stringify({ mcpServers: servers }));
    await writeFile(promptPath, "Be brief.");
    return { configPath, promptPath };
  }
  async function run(launch: EngineLaunch, text = "Hi", images: ImageBlock[] = []) {
    let argv = "";
    const proc = await engine.open(launch, async (cmd, env) => {
      const made = await work.spawn(cmd, { cwd, env });
      // Empty for as long as it is still being started.
      for (let i = 0; i < 100 && !argv; i++) {
        argv = await readFile(`/proc/${made.pid}/cmdline`, "utf8").catch(() => cmd.join(" "));
        if (!argv) await Bun.sleep(5);
      }
      return made;
    });
    proc.say(text, images);
    await proc.hangUp();
    const items: StreamItem[] = [];
    for await (const item of proc.items) items.push(item);
    const result = items.flatMap((item) => (item.kind === "result" ? [item.result] : []))[0];
    const setups = items.filter((item) => item.kind === "setup");
    return { items, result, setups, argv, code: await proc.exited };
  }
  const turn = async (resume?: string): Promise<EngineLaunch> => ({
    kind: "turn",
    env: (await engine.login()).env,
    ...(await files({ devpit: api.devpit })),
    strict: true,
    servers: ["devpit"],
    reads: [],
    ownServers: false,
    sources: "user",
    model: "gpt-5.5",
    ...(resume ? { resume } : {}),
  });
  const patch = (path: string, line: string): Call => ({
    type: "custom_tool_call",
    name: "apply_patch",
    input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-${line}\n+changed\n*** End Patch`,
  });
  const call = (name: string, args: object, namespace?: string): Call => ({
    type: "function_call",
    name,
    arguments: JSON.stringify(args),
    ...(namespace ? { namespace } : {}),
  });

  test("answers with the devpit tools and the person's key, and goes on with its conversation", async () => {
    const first = await run(await turn());
    expect(first.code).toBe(0);
    expect(first.setups).toEqual([
      {
        kind: "setup",
        permissionMode: "dontAsk",
        tools: ["mcp__devpit__bye", "mcp__devpit__hello"],
      },
    ]);
    expect(first.items).toContainEqual({
      kind: "mcp",
      servers: [{ name: "devpit", status: "connected" }],
    });
    expect(first.result).toMatchObject({
      ok: true,
      result: "Hello",
      tokens: { input: 10, cacheRead: 4, cacheWrite: 0, output: 2 },
    });
    expect(api.keys).toEqual([`Bearer ${KEY}`]);

    const second = await run(await turn(first.result?.cliSessionId), "And now?");
    expect(second.result).toMatchObject({ ok: true, usage: { inputTokens: 10, outputTokens: 2 } });
    expect(second.result?.cliSessionId).toBe(first.result?.cliSessionId as string);
    const input = JSON.stringify(api.asked[1]?.input);
    expect(input).toContain("Hi");
    expect(input.match(/Be brief\./g)).toHaveLength(1);
  }, 60_000);

  test("gives the model the pictures sent along", async () => {
    const data = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ).toString("base64");
    const source = { type: "base64" as const, media_type: "image/png", data };
    const { result } = await run(await turn(), "What is it?", [{ type: "image", source }]);
    expect(result?.ok).toBe(true);
    expect(JSON.stringify(api.asked[0]?.input)).toContain("data:image/png;base64,iVBOR");
  }, 60_000);

  test("says that a conversation is not there", async () => {
    const { result, items } = await run(await turn("0199a213-81c0-7800-8aa1-bbab2a035a53"));
    expect(result).toMatchObject({ ok: false, conversationMissing: true });
    expect(items).toHaveLength(1);
    expect((await run(await turn("gone"))).result?.conversationMissing).toBe(true);
  }, 60_000);

  test("reads, writes and runs nothing of the computer's, and only the tools it was given", async () => {
    const launch = {
      ...(await turn()),
      kind: "agent_run",
      model: "gpt-5.5",
      servers: [],
      exactTools: ["mcp__devpit__hello"],
      builtIn: [],
    } as EngineLaunch;
    api.calls = [
      patch(outside, "outside-secret"),
      patch(outside, "a wrong guess"),
      patch(join(home.home, "nothing.txt"), "x"),
      {
        type: "custom_tool_call",
        name: "apply_patch",
        input: "*** Begin Patch\n*** Add File: made.txt\n+x\n*** End Patch",
      },
      call("exec_command", { cmd: `cat ${outside}` }),
      call("shell", { command: ["cat", outside] }),
      call("view_image", { path: outside }),
      call("bye", {}, "mcp__devpit"),
      {
        type: "tool_search_call",
        execution: "client",
        arguments: { query: "hello" },
      },
      call("hello", {}, "mcp__devpit"),
    ];
    const { result, setups, items } = await run(launch, "Use $mine and read @outside.txt");
    expect(result).toMatchObject({ ok: true, result: "Hello" });
    expect(setups).toEqual([
      { kind: "setup", permissionMode: "dontAsk", tools: ["mcp__devpit__hello"] },
    ]);
    expect(api.ran).toEqual(["hello"]);
    const told = api.outputs;
    for (const each of told.slice(0, 8))
      expect(each).toMatch(/^"unsupported (custom tool )?call: /);
    expect(await readFile(outside, "utf8")).toBe("outside-secret\nline two\n");
    expect(await readdir(cwd)).toEqual(["AGENTS.md"]);
    const seen = JSON.stringify(api.asked.at(-1));
    expect(seen).not.toContain("MARK-");
    expect(seen).not.toContain("line two");
    const used = items.flatMap((i) => (i.kind === "event" ? [i.event] : []));
    expect(used.filter(({ kind }) => kind === "tool_use")).toMatchObject([
      { name: "mcp__devpit__hello" },
    ]);
    expect(used.filter(({ kind }) => kind === "tool_result")).toMatchObject([
      { isError: false, text: "ran hello" },
    ]);
  }, 60_000);

  test("every model it knows is given the devpit tools, and none of Codex's own", async () => {
    await run(await turn());
    const listed = await Bun.file(join(home.home, "codex", "models.json")).json();
    expect(listed.models.length).toBeGreaterThan(1);
    const own = [
      "list_mcp_resource_templates",
      "list_mcp_resources",
      "read_mcp_resource",
      "tool_search",
    ];
    type Tool = { name?: string; type: string; tools?: Tool[] };
    const names = (tools: Tool[]): string[] =>
      tools.flatMap((t) => (t.name === "functions" ? names(t.tools ?? []) : [t.name ?? t.type]));
    for (const { slug } of listed.models) {
      api.ran.length = 0;
      api.calls = [call("hello", {}, "mcp__devpit")];
      const before = api.asked.length;
      const { result } = await run({ ...(await turn()), model: slug });
      expect([slug, result?.ok, api.ran]).toEqual([slug, true, ["hello"]]);
      const asked = api.asked[before];
      const given = [
        ...(asked?.tools ?? []),
        ...(asked?.input ?? []).flatMap((i) => i.tools ?? []),
      ];
      expect([slug, names(given as Tool[]).sort()]).toEqual([slug, own]);
    }
    await expect(run({ ...(await turn()), model: "gpt-unheard-of" })).rejects.toMatchObject({
      code: "model_unknown",
    });
  }, 120_000);

  test("a model with nothing but its job has no server", async () => {
    const bare = await files({});
    const { result, setups } = await run({ kind: "bare", model: "gpt-5.5", ...bare });
    expect(result).toMatchObject({ ok: true, result: "Hello" });
    expect(setups).toEqual([{ kind: "setup", permissionMode: "dontAsk", tools: [] }]);
  }, 60_000);

  test("tells the devpit MCP that does not answer, and a key that is not accepted", async () => {
    const launch = await turn();
    await files({ devpit: { ...api.devpit, url: "http://127.0.0.1:1/mcp" } });
    expect((await run(launch)).items).toContainEqual({
      kind: "mcp",
      servers: [{ name: "devpit", status: "failed" }],
    });
    api.refuses = true;
    expect((await run(await turn())).result).toMatchObject({ ok: false, errorCode: "cli_login" });
  }, 60_000);

  test("what OpenAI writes of a key stays on this computer, without the key", async () => {
    const echo = `Incorrect API key provided: ${KEY.slice(0, 8)}*****${KEY.slice(-4)}. Whole: ${KEY}`;
    for (const status of [401, 400]) {
      api.fails = { status, message: echo };
      const { result, items } = await run(await turn());
      expect(result?.ok).toBe(false);
      expect(JSON.stringify(items)).not.toContain("Incorrect");
      expect(logged.at(-1)).toContain("Incorrect API key provided");
      for (const text of [JSON.stringify(items), ...logged])
        for (const piece of [KEY, KEY.slice(0, 8), KEY.slice(-4)])
          expect(text).not.toContain(piece);
    }
  }, 60_000);

  test("leaves neither the key nor the process's token on disk or in its command line", async () => {
    const { argv } = await run(await turn());
    expect(argv).toContain("app-server");
    const at = join(home.home, "codex");
    const all = [argv];
    for (const name of await readdir(at, { recursive: true })) {
      const path = join(at, name);
      if ((await stat(path)).isFile()) all.push(await readFile(path, "latin1"));
    }
    expect(all.length).toBeGreaterThan(2);
    for (const text of all) {
      expect(text.includes(KEY)).toBe(false);
      expect(text.includes("process-token")).toBe(false);
    }
  }, 60_000);
});
