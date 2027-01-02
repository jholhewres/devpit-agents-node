import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Clock,
  DevpitNode,
  HiddenValues,
  Nanobots,
  nodePaths,
  Reviews,
  Summaries,
  Supervisor,
  streamLogger,
  type UsageLine,
  UsageLog,
} from "@devpit/node-core";
import type { NanobotDone, NanobotStart } from "@devpit/protocol";
import { fakeBin } from "./fake-bin.ts";
import { eventually, FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let nanobots: Nanobots;
let summaries: Summaries;
let reviews: Reviews;
let usage: UsageLog;
let usageDir: string;
let logged: string[];

/** Words of what ran: none may reach the file. */
const PRIVATE = ["Acme Invoices", "SECRETJOB", "client@example.com", "SECRETITEM", "SECRETANSWER"];
/** What is kept on this computer: a key of a service and a login. Made up. */
const KEY = "mk_live_Ab3dEf7hIj9kLm2nOp5q";
const LOGIN = "Login7pass9word3xyz";
const order = (runId: string, over: Partial<NanobotStart> = {}): NanobotStart => ({
  v: 1,
  type: "nanobot.start",
  runId,
  nanobot: { id: "bot1", name: "Acme Invoices" },
  model: "haiku",
  instruction: `SECRETJOB CASE-${runId}.`,
  fields: [{ name: "amount", about: "How much" }],
  items: [{ subject: "SECRETITEM", from: "client@example.com" }],
  answers: [],
  ...over,
});
const INIT = {
  type: "system",
  subtype: "init",
  session_id: "s",
  model: "small-1",
  permissionMode: "dontAsk",
  tools: [],
  mcp_servers: [],
};
const MESSAGE = {
  type: "assistant",
  message: {
    id: "m1",
    model: "small-1",
    usage: { input_tokens: 30, cache_creation_input_tokens: 4, output_tokens: 1 },
    content: [{ type: "text", text: "SECRETANSWER" }],
  },
};
const model = (input: number, output: number) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
});
const OUTCOME = { kind: "result", summary: "SECRETANSWER", items: [] };
const answer = (modelUsage: object, more: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  session_id: "s",
  result: JSON.stringify(OUTCOME),
  usage: { input_tokens: 30, output_tokens: 10 },
  modelUsage,
  ...more,
});
/** What the CLI says in its `n`th process of a case; after `hang` it says nothing more. */
const says = (name: string, lines: object[], { n = 1, hang = false } = {}) =>
  writeFile(
    join(home.home, `${name}.${n}`),
    [...lines.map((l) => JSON.stringify(l)), ...(hang ? ["HANG"] : []), ""].join("\n"),
  );
const done = async (runId: string) =>
  (await cloud.waitFor("nanobot.done", (m) => m.runId === runId, 10_000)) as NanobotDone;
const text = async () => {
  const names = await readdir(usageDir).catch(() => []);
  return (await Promise.all(names.map((name) => Bun.file(join(usageDir, name)).text()))).join("");
};
const lines = async () => {
  await usage.flush();
  return (await text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as UsageLine);
};

beforeEach(async () => {
  home = await tempHome("dpn-usage-runs-");
  logged = [];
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
    backoff: { baseMs: 20, maxMs: 50 },
  });
  // Says what the case named in its input has for it: by the instruction, or by what was said.
  const bin = await fakeBin(
    home.home,
    "claude-usage",
    `input=$(cat)
prev=""; for a in "$@"; do [ "$prev" = "--system-prompt-file" ] && input="$input $(cat "$a")"; prev="$a"; done
name=$(printf '%s' "$input" | grep -o 'CASE-[a-z0-9]*' | head -1); name="\${name#CASE-}"
n=$(($(cat "$HOME/$name.n" 2>/dev/null || echo 0) + 1)); echo "$n" > "$HOME/$name.n"
while IFS= read -r line; do
  if [ "$line" = "HANG" ]; then : > "$HOME/$name.hangs"; exec sleep 30; fi
  printf '%s\\n' "$line"
done < "$HOME/$name.$n"`,
  );
  const logger = streamLogger((line) => logged.push(line), "debug");
  usageDir = paths.usage;
  usage = new UsageLog({
    dir: usageDir,
    logger,
    hidden: async () => new HiddenValues([LOGIN], [KEY]),
  });
  const options = {
    node,
    supervisor: new Supervisor({ limit: () => 2, logger, graceMs: 500 }),
    clock: new Clock(),
    claudeBin: () => bin,
    env: { PATH: "/usr/bin:/bin", HOME: home.home },
    logger,
    usage,
  };
  nanobots = new Nanobots({ ...options, runDir: join(paths.run, "nanobots") });
  const small = { ...options, runDir: join(paths.run, "summaries") };
  summaries = new Summaries(small);
  reviews = new Reviews(small);
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await Promise.all([nanobots.stopAll(), summaries.stopAll(), reviews.stopAll()]);
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

test("a run tells its tokens by model, and nothing of what it was about", async () => {
  await says("ok", [INIT, MESSAGE, answer({ "small-1": model(30, 10), "large-1": model(5, 2) })]);
  cloud.send(order("ok"));
  expect((await done("ok")).status).toBe("ok");
  const all = await lines();
  expect(all.map((l) => [l.model, l.tokens.input, l.tokens.output])).toEqual([
    ["small-1", 30, 10],
    ["large-1", 5, 2],
  ]);
  for (const line of all) {
    expect(line).toMatchObject({ source: "nanobot", runId: "ok", nanobotId: "bot1", v: 1 });
    expect(Object.keys(line).sort()).toEqual(
      "at cli execution key model nanobotId runId source tokens v".split(" "),
    );
  }
  const written = await text();
  for (const word of [...PRIVATE, home.home]) expect(written).not.toContain(word);
});

test("an answer asked for again is another process: both count, in one line", async () => {
  await says("twice", [INIT, answer({ "small-1": model(30, 10) }, { result: "no JSON" })]);
  await says("twice", [INIT, answer({ "small-1": model(40, 20) })], { n: 2 });
  cloud.send(order("twice"));
  expect((await done("twice")).status).toBe("ok");
  expect((await lines()).map((l) => l.tokens)).toMatchObject([{ input: 70, output: 30 }]);
  // The same order again is the same work, told from memory.
  cloud.send(order("twice"));
  await until(() => cloud.messages("nanobot.done").length === 2);
  expect(await lines()).toHaveLength(1);
});

test("one that fails tells what is known of it, as partial", async () => {
  const failed = { subtype: "error_during_execution", is_error: true, result: "SECRETANSWER" };
  await says("fails", [INIT, answer({ "small-1": model(30, 10) }, failed)]);
  cloud.send(order("fails"));
  expect((await done("fails")).status).toBe("error");
  const [line] = await lines();
  // The call that failed may not be in what the CLI told.
  expect(line).toMatchObject({ tokens: { input: 30, output: 10 }, partial: true });
  expect(await text()).not.toContain("SECRETANSWER");
});

test("stopped with something known it says so, as partial; with nothing known it says nothing", async () => {
  await says("known", [INIT, MESSAGE], { hang: true });
  await says("unknown", [INIT], { hang: true });
  for (const runId of ["known", "unknown"]) {
    cloud.send(order(runId));
    await eventually(() => Bun.file(join(home.home, `${runId}.hangs`)).exists(), 10_000);
    cloud.send({ v: 1, type: "nanobot.cancel", runId });
    expect((await done(runId)).status).toBe("cancelled");
  }
  const all = await lines();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ runId: "known", partial: true });
  expect(all[0]?.tokens).toEqual({ input: 30, cacheRead: 0, cacheWrite: 4 });
});

test("one that the node's own stop ends is written before the node is gone", async () => {
  // Its run ends a while after its process: the stop waits for the run.
  const [engine] = nanobots["engines"];
  if (!engine) throw new Error("no engine");
  const open = engine.open.bind(engine);
  engine.open = async (...given) => {
    const proc = await open(...given);
    const exited = proc.exited.then(async (code) => {
      await Bun.sleep(300);
      return code;
    });
    return Object.assign(Object.create(proc), { exited });
  };
  await says("stop", [INIT, MESSAGE], { hang: true });
  cloud.send(order("stop"));
  await eventually(() => Bun.file(join(home.home, "stop.hangs")).exists(), 10_000);
  const added: UsageLine[] = [];
  const add = usage.add.bind(usage);
  usage.add = (some) => {
    added.push(...some);
    add(some);
  };
  await nanobots.stopAll();
  expect(added).toHaveLength(1);
  expect(await lines()).toMatchObject([{ runId: "stop", partial: true }]);
});

/** A CLI that says a kept key and a login wherever it can. */
const repeats = (result: string) => [
  { ...INIT, model: KEY, session_id: KEY },
  {
    type: "assistant",
    message: {
      ...MESSAGE.message,
      id: KEY,
      model: `${KEY}-${LOGIN}`,
      content: [{ type: "text", text: `${KEY} ${LOGIN}` }],
    },
  },
  answer(
    { [KEY]: model(30, 10), [`small-${LOGIN}`]: model(20, 5), "small-1": model(5, 2) },
    { result },
  ),
];
const noKey = async () => {
  const written = await text();
  for (const value of [KEY, LOGIN])
    for (const as of [value, value.toUpperCase(), Buffer.from(value).toString("base64")])
      expect(written).not.toContain(as);
};

test("a kept key or login that a NanoBot's CLI repeats is not in the file, and its tokens count", async () => {
  await says("keys", repeats(JSON.stringify({ ...OUTCOME, summary: `${KEY} ${LOGIN}` })));
  cloud.send(order("keys", { instruction: `CASE-keys uses ${KEY} and ${LOGIN}` }));
  expect((await done("keys")).status).toBe("ok");
  const all = await lines();
  expect(all.map((l) => [l.model, l.tokens.input])).toEqual([
    ["***", 30],
    ["small-***", 20],
    ["small-1", 5],
  ]);
  expect(new Set(all.map((l) => l.key)).size).toBe(3);
  await noKey();
});

test("nor one of a run that is stopped, told only by its messages", async () => {
  await says("cut", repeats("").slice(0, 2), { hang: true });
  cloud.send(order("cut"));
  await eventually(() => Bun.file(join(home.home, "cut.hangs")).exists(), 10_000);
  cloud.send({ v: 1, type: "nanobot.cancel", runId: "cut" });
  await done("cut");
  expect((await lines()).map((l) => l.model)).toEqual(["***-***"]);
  await noKey();
});

test("two runs at once each have their own line", async () => {
  await says("a", [INIT, answer({ "small-1": model(1, 1) })]);
  await says("b", [INIT, answer({ "small-1": model(2, 2) })]);
  cloud.send(order("a"));
  cloud.send(order("b"));
  await Promise.all([done("a"), done("b")]);
  const all = await lines();
  expect(Object.fromEntries(all.map((l) => [l.runId, l.tokens.input]))).toEqual({ a: 1, b: 2 });
  expect(new Set(all.map((l) => l.key)).size).toBe(2);
});

test("a disk that refuses the file changes nothing of the run", async () => {
  await rm(usageDir, { recursive: true, force: true });
  await writeFile(usageDir, "in the way");
  for (const runId of ["d1", "d2"]) {
    await says(runId, [INIT, answer({ "small-1": model(1, 1) })]);
    cloud.send(order(runId));
    expect(await done(runId)).toMatchObject({ status: "ok", outcome: OUTCOME });
  }
  expect(logged.filter((line) => line.includes("token counts cannot be written"))).toHaveLength(1);
});

/** Both are given only what was said, by which the fake CLI knows its case. */
const MEMORY = [
  {
    source: "memory_summary",
    ended: "memory.summarized",
    result: "SECRETANSWER",
    ask: (id: string) =>
      cloud.send({
        v: 1,
        type: "memory.summarize",
        summaryId: id,
        model: "haiku",
        said: [{ by: "operator", text: `SECRETITEM CASE-${id}` }],
        lang: "en",
      }),
  },
  {
    source: "memory_review",
    ended: "memory.reviewed",
    result: JSON.stringify([{ refs: ["r1"], category: "fact", content: "SECRETANSWER" }]),
    ask: (id: string) =>
      cloud.send({
        v: 1,
        type: "memory.review",
        reviewId: id,
        model: "haiku",
        said: [{ ref: "r1", by: "operator", text: `SECRETITEM CASE-${id}` }],
        most: 3,
        lang: "en",
      }),
  },
] as const;

describe.each(MEMORY)("what a run of $source used", ({ source, ended, result, ask }) => {
  const end = (id: string) =>
    cloud.waitFor(ended, (m) => ("summaryId" in m ? m.summaryId : m.reviewId) === id, 10_000);

  test("is told by model, and nothing of what was said or answered", async () => {
    const both = { "small-1": model(50, 9), "large-1": model(5, 2) };
    await says("good", [INIT, MESSAGE, answer(both, { result })]);
    ask("good");
    expect((await end("good")).status).toBe("ok");
    const all = await lines();
    expect(all.map((l) => [l.source, l.runId, l.model, l.tokens.input, l.tokens.output])).toEqual([
      [source, "good", "small-1", 50, 9],
      [source, "good", "large-1", 5, 2],
    ]);
    expect(new Set(all.map((l) => l.key)).size).toBe(2);
    for (const line of all)
      expect(Object.keys(line).sort()).toEqual(
        "at cli execution key model runId source tokens v".split(" "),
      );
    const written = await text();
    for (const word of [...PRIVATE, "r1", home.home]) expect(written).not.toContain(word);
    // The same order again is the same work, told from memory.
    ask("good");
    await until(() => cloud.messages(ended).length === 2);
    expect(await lines()).toHaveLength(2);
  });

  test("has no kept key or login that the CLI repeats", async () => {
    await says("keys", repeats(result));
    ask("keys");
    await end("keys");
    expect((await lines()).map((l) => l.model)).toEqual(["***", "small-***", "small-1"]);
    await noKey();
  });

  test("is partial when it failed, and none when nothing is known", async () => {
    const failed = { subtype: "error_during_execution", is_error: true, result: "SECRETANSWER" };
    await says("fails", [INIT, answer({ "small-1": model(30, 10) }, failed)]);
    await says("silent", [INIT]);
    for (const id of ["fails", "silent"]) {
      ask(id);
      expect((await end(id)).status).toBe("error");
    }
    const all = await lines();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ source, runId: "fails", partial: true });
    expect(all[0]?.tokens).toMatchObject({ input: 30, output: 10 });
    expect(await text()).not.toContain("SECRETANSWER");
  });

  test("is not in the way of the run when the disk refuses it", async () => {
    await writeFile(usageDir, "in the way");
    await says("disk", [INIT, answer({ "small-1": model(1, 1) }, { result })]);
    ask("disk");
    expect((await end("disk")).status).toBe("ok");
    await until(() => logged.some((line) => line.includes("token counts cannot be written")));
  });
});

test("a review whose answer is no list used all that is told of it", async () => {
  await says("nolist", [INIT, answer({ "small-1": model(3, 1) }, { result: "SECRETANSWER" })]);
  MEMORY[1].ask("nolist");
  await cloud.waitFor("memory.reviewed", (m) => m.error?.code === "unreadable", 10_000);
  const [line] = await lines();
  expect(line).toMatchObject({ source: "memory_review", tokens: { input: 3, output: 1 } });
  expect(line?.partial).toBeUndefined();
});
