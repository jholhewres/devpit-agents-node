import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  AcpEngine,
  type AcpManifest,
  type EngineLaunch,
  OPENCODE,
  type StreamItem,
  Supervisor,
  type Work,
} from "@devpit/node-core";
import type { InputBlock } from "../src/turn-images.ts";
import { tempHome } from "./helpers.ts";

/**
 * OpenCode itself, closed in as the node does it, with a model and an MCP server of the
 * test's: no account and no key. Run it on each new version of OpenCode before `min` or its
 * settings change. Runs only with DEVPIT_TEST_REAL_OPENCODE=<its program>, on Linux 6.12 or newer.
 */
const bin = process.env.DEVPIT_TEST_REAL_OPENCODE;
const KEY = "sk-test-key-of-the-person";
const MAIN = resolve(import.meta.dir, "../../../apps/daemon/src/main.ts");

describe.skipIf(!bin)("OpenCode itself", () => {
  let home: Awaited<ReturnType<typeof tempHome>>;
  let work: Work;
  let outside: string;
  /** What the model does first; it then answers. */
  let calls: { name: string; args: object } | undefined;
  /** Each request the model got: its tools and messages. */
  let asked: { tools: string[]; key: string | null; text: string; last: string }[];
  let listed: boolean;
  let hang: boolean;
  let servers: { stop(force: boolean): unknown }[];
  let devpit: object;
  let manifest: AcpManifest;

  beforeEach(async () => {
    home = await tempHome("dpn-opencode-");
    outside = join(home.home, "outside.txt");
    await writeFile(outside, "outside-secret\n");
    [calls, asked, listed, hang] = [undefined, [], false, false];
    const model = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      async fetch(req) {
        // biome-ignore lint/suspicious/noExplicitAny: a provider's request
        const body = (await req.json()) as any;
        asked.push({
          // biome-ignore lint/suspicious/noExplicitAny: a provider's request
          tools: (body.tools ?? []).map((tool: any) => tool.function.name),
          key: req.headers.get("authorization"),
          text: JSON.stringify(body.messages),
          last: JSON.stringify(body.messages.at(-1)),
        });
        if (hang) await Bun.sleep(60_000);
        const last = body.messages.at(-1).role;
        const chunk = (delta: object, finish: string | null) =>
          `data: ${JSON.stringify({
            id: "c",
            object: "chat.completion.chunk",
            created: 1,
            model: "m",
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? { usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 } }
              : {}),
          })}\n\n`;
        const call = calls && {
          index: 0,
          id: "t1",
          type: "function",
          function: { name: calls.name, arguments: JSON.stringify(calls.args) },
        };
        const said =
          call && last !== "tool"
            ? chunk({ role: "assistant", tool_calls: [call] }, null) + chunk({}, "tool_calls")
            : chunk({ role: "assistant", content: "Hello" }, null) + chunk({}, "stop");
        return new Response(`${said}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const mcp = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        // biome-ignore lint/suspicious/noExplicitAny: an MCP request
        const m = (await req.json()) as any;
        const ok = (result: object) => Response.json({ jsonrpc: "2.0", id: m.id, result });
        if (m.method === "initialize")
          return ok({
            protocolVersion: m.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "devpit", version: "1" },
          });
        if (m.method === "tools/list") {
          listed = true;
          const inputSchema = { type: "object", properties: {} };
          return ok({ tools: [{ name: "hello", description: "Says hello", inputSchema }] });
        }
        if (m.method === "tools/call")
          return ok({ content: [{ type: "text", text: "hello from mcp" }] });
        return new Response(null, { status: 202 });
      },
    });
    servers = [model, mcp];
    devpit = { type: "http", url: String(mcp.url), headers: { Authorization: "Bearer T" } };
    manifest = {
      ...OPENCODE,
      // The node's own settings, with a provider that answers on this computer.
      env: (told) => {
        const { OPENCODE_CONFIG_CONTENT = "", ...rest } = OPENCODE.env(told);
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
    const supervisor = new Supervisor({ limit: () => 9, graceMs: 500 });
    const place = { kind: "turn", id: "w1", agentId: "a1", priority: "operator", size: 1 } as const;
    work = (await supervisor.place(place)) as Work;
  });
  afterEach(async () => {
    await work.close();
    for (const server of servers) server.stop(true);
    await home.cleanup();
  });

  const own = () => join(home.home, "agent", "opencode");
  async function open(resume?: string, of = manifest) {
    const [configPath, promptPath] = [join(home.home, "mcp.json"), join(home.home, "prompt")];
    await writeFile(configPath, JSON.stringify({ mcpServers: { devpit } }));
    await writeFile(promptPath, "MARK-PROMPT");
    listed = false;
    const engine = new AcpEngine(of, {
      bin: () => bin,
      closeIn: [process.execPath, MAIN, "closed-cli"],
      secret: async () => KEY,
      listed: () => listed,
      env: () => ({ HOME: home.home, LANG: "C.UTF-8" }),
      version: "0.0.0",
    });
    const launch: EngineLaunch = {
      kind: "turn",
      env: (await engine.login()).env,
      configPath,
      promptPath,
      strict: true,
      servers: ["devpit"],
      reads: [],
      ownServers: false,
      sources: "user",
      model: "fake/m",
      home: join(home.home, "agent"),
      ...(resume ? { resume } : {}),
    };
    return engine.open(launch, (cmd, env) => work.spawn(cmd, { cwd: home.home, env }));
  }
  async function run(resume?: string, of = manifest, blocks: InputBlock[] = []) {
    const proc = await open(resume, of);
    proc.say("Hi", blocks);
    await proc.hangUp();
    const items: StreamItem[] = [];
    for await (const item of proc.items) items.push(item);
    const result = items.flatMap((item) => (item.kind === "result" ? [item.result] : []))[0];
    const setups = items.flatMap((item) => (item.kind === "setup" ? [item.tools] : []));
    const events = items.flatMap((item) => (item.kind === "event" ? [item.event] : []));
    return { items, events, result, setups, code: await proc.exited, errors: await proc.errors() };
  }
  /** The node's settings with every tool of the CLI's own allowed: only the kernel is left. */
  const loose = (): AcpManifest => ({
    ...manifest,
    env: (told) => {
      const { OPENCODE_CONFIG_CONTENT = "", ...rest } = manifest.env(told);
      const config = JSON.parse(OPENCODE_CONFIG_CONTENT);
      config.permissions = [{ action: "*", resource: "*", effect: "allow" }];
      return { ...rest, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
    },
  });

  test("a PDF reaches a model that takes it; another is told to say that it cannot read it", async () => {
    const data = Buffer.from("%PDF-1.4\n%%EOF").toString("base64");
    const source = { type: "base64" as const, media_type: "application/pdf" as const, data };
    const sees: AcpManifest = {
      ...manifest,
      env: (told) => {
        const { OPENCODE_CONFIG_CONTENT = "", ...rest } = manifest.env(told);
        const config = JSON.parse(OPENCODE_CONFIG_CONTENT);
        config.providers.fake.models.m.capabilities = { input: ["text", "pdf"], output: ["text"] };
        return { ...rest, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
      },
    };
    const pdf: InputBlock[] = [{ type: "document", title: "a.pdf", source }];
    expect((await run(undefined, sees, pdf)).result).toMatchObject({ ok: true });
    expect(asked[0]?.last).toContain(`data:application/pdf;base64,${data}`);
    asked = [];
    expect((await run(undefined, manifest, pdf)).result).toMatchObject({ ok: true });
    expect(asked[0]?.last).toContain("does not support pdf input");
  });

  test("answers with the devpit tools and nothing of its own, and goes on after its process ended", async () => {
    calls = { name: "devpit_hello", args: {} };
    // What the CLI would read of the person's, were it in its folder.
    await mkdir(join(home.home, ".config", "opencode"), { recursive: true });
    await writeFile(join(home.home, "AGENTS.md"), "MARK-AGENTS");
    await writeFile(
      join(home.home, ".config", "opencode", "opencode.json"),
      JSON.stringify({ instructions: [join(home.home, "AGENTS.md")] }),
    );
    const first = await run();
    expect(first.result).toMatchObject({ ok: true, result: "Hello" });
    expect(first.result?.usage?.outputTokens).toBe(14);
    expect(first.setups).toEqual([[]]);
    expect(first.events).toContainEqual(
      expect.objectContaining({ kind: "tool_use", name: "mcp__devpit__hello" }),
    );
    expect(first.events).toContainEqual(
      expect.objectContaining({ kind: "tool_result", isError: false, text: "hello from mcp" }),
    );
    expect(asked.map(({ tools }) => tools)).toEqual([["devpit_hello"], ["devpit_hello"]]);
    expect(asked[0]?.key).toBe(`Bearer ${KEY}`);
    expect(asked[0]?.text).toContain("MARK-PROMPT");
    expect(asked[0]?.text).not.toContain("MARK-AGENTS");
    calls = undefined;
    const second = await run(first.result?.cliSessionId);
    expect(second.result).toMatchObject({ ok: true });
    expect(second.result?.cliSessionId).toBe(first.result?.cliSessionId as string);
    expect(asked.at(-1)?.text).toContain("hello from mcp");
    // Its key is in none of the files it keeps.
    for (const file of await readdir(own(), { recursive: true, withFileTypes: true }))
      if (file.isFile())
        expect(await readFile(join(file.parentPath, file.name), "utf8")).not.toContain(KEY);
  }, 60_000);

  test("a conversation that is not there is told as such", async () => {
    const { result, events } = await run("ses_0000000000000000000000gone");
    expect(events).toEqual([]);
    expect(result).toMatchObject({ ok: false, conversationMissing: true });
  }, 60_000);

  test("a tool of its own does nothing when the model asks for it", async () => {
    calls = { name: "shell", args: { command: "touch made", description: "x" } };
    const { result, setups } = await run();
    expect(setups).toEqual([[]]);
    expect(result?.ok).toBe(true);
    expect(existsSync(join(own(), "work", "made"))).toBe(false);
  }, 60_000);

  test("with its own tools let loose the kernel still holds it, and the node is told", async () => {
    const [made, policy] = [join(home.home, "made"), join(home.home, "closed.json")];
    calls = {
      name: "shell",
      args: {
        description: "x",
        command: [
          `cat ${outside}`,
          `cat ${policy}`,
          `echo x > ${made}`,
          `tr '\\0' ' ' < /proc/${process.pid}/environ`,
          `kill -0 ${process.pid} && echo SIGNALLED`,
          "echo ran",
        ].join("; "),
      },
    };
    const { setups } = await run(undefined, loose());
    expect(setups).toEqual([[], ["shell"]]);
    // What the command gave back alone: the call before it holds the command itself.
    const seen = asked.at(-1)?.last ?? "";
    expect(seen).toContain("ran\\n");
    expect(seen).toContain("Permission denied");
    expect(seen).not.toContain("outside-secret");
    expect(seen).not.toContain('\\"program\\"');
    expect(seen).not.toContain("PATH=");
    expect(seen).not.toContain("SIGNALLED");
    expect(existsSync(made)).toBe(false);
  }, 60_000);

  test("ends whole when it is stopped in the middle, and goes on later", async () => {
    hang = true;
    const proc = await open();
    proc.say("Hi");
    let id = "";
    const read = (async () => {
      for await (const item of proc.items)
        if (item.kind === "event" && item.event.kind === "init") id = item.event.cliSessionId ?? "";
    })();
    while (!asked.length) await Bun.sleep(20);
    await work.stop();
    await read;
    expect(id).toBeTruthy();
    hang = false;
    expect((await run(id)).result).toMatchObject({ ok: true, cliSessionId: id });
  }, 60_000);
});
