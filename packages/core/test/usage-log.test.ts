import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Logger,
  parseStreamLine,
  silentLogger,
  type UsageLine,
  UsageLog,
  UsageTally,
} from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

const INIT = { type: "system", subtype: "init", session_id: "s", model: "small-1" };
const said = (id: string, usage: object, model = "small-1") => ({
  type: "assistant",
  message: { id, model, usage, content: [{ type: "text", text: "private words" }] },
});
const model = (input: number, output: number, more: object = {}) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
  costUSD: 0.1,
  ...more,
});
const answer = (modelUsage: object | undefined, more: object = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "private words",
  session_id: "s",
  usage: { input_tokens: 1, output_tokens: 1 },
  ...(modelUsage ? { modelUsage } : {}),
  ...more,
});
const OF = { source: "nanobot", runId: "run1", nanobotId: "bot1" } as const;
const hear = (tally: UsageTally, ...lines: object[]) => {
  for (const line of lines)
    for (const item of parseStreamLine(JSON.stringify(line))) tally.hear(item);
};
const tokensOf = (lines: UsageLine[]) =>
  Object.fromEntries(lines.map((l) => [l.model ?? "", l.tokens]));

describe("what a run used", () => {
  test("a line for each model, with the cache's two lifetimes as the CLI tells them", () => {
    const tally = new UsageTally("claude", "small");
    tally.spawning();
    const cache = {
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 50,
      cacheCreationEphemeral5mInputTokens: 30,
      cacheCreationEphemeral1hInputTokens: 20,
    };
    hear(tally, INIT, answer({ "small-1": model(10, 5, cache), "large-1[1m]": model(7, 3) }));
    const lines = tally.lines(OF, Date.UTC(2030, 0, 2, 3, 4, 5));
    expect(lines[0]).toEqual({
      v: 1,
      key: `${lines[0]?.execution}/small-1`,
      execution: expect.stringMatching(/^[0-9a-f-]{36}$/),
      ...OF,
      cli: "claude",
      model: "small-1",
      at: "2030-01-02T03:04:05.000Z",
      tokens: {
        input: 10,
        output: 5,
        cacheRead: 900,
        cacheWrite: 50,
        cacheWrite5m: 30,
        cacheWrite1h: 20,
      },
    });
    // Not told apart: left out, never a zero.
    expect(lines[1]?.tokens).toEqual({ input: 7, output: 3, cacheRead: 0, cacheWrite: 0 });
    expect(new Set(lines.map((l) => l.key)).size).toBe(2);
  });

  test("a running total told again counts once, and another process is added", () => {
    const tally = new UsageTally("claude");
    tally.spawning();
    const usage = { input_tokens: 10, output_tokens: 1 };
    hear(tally, INIT, said("m1", usage), said("m1", usage), answer({ "small-1": model(10, 5) }));
    tally.again();
    hear(tally, INIT, said("m2", usage), answer({ "small-1": model(25, 9) }));
    tally.spawning();
    hear(tally, INIT, answer({ "small-1": model(100, 50) }));
    const lines = tally.lines(OF);
    expect(tokensOf(lines)["small-1"]).toMatchObject({ input: 125, output: 59 });
    expect(lines[0]?.partial).toBeUndefined();
  });

  test("cut short, what its messages told since its last answer counts once, and says it is partial", () => {
    const tally = new UsageTally("claude");
    tally.spawning();
    hear(tally, INIT, answer({ "small-1": model(10, 5) }));
    tally.again();
    const usage = {
      input_tokens: 3,
      cache_read_input_tokens: 40,
      cache_creation_input_tokens: 9,
      cache_creation: { ephemeral_5m_input_tokens: 9, ephemeral_1h_input_tokens: 0 },
      output_tokens: 1,
    };
    hear(tally, said("m2", usage), said("m2", usage), said("m3", usage, "large-1"));
    const lines = tally.lines(OF);
    expect(tokensOf(lines)).toEqual({
      "small-1": {
        input: 13,
        output: 5,
        cacheRead: 40,
        cacheWrite: 9,
        cacheWrite5m: 9,
        cacheWrite1h: 0,
      },
      // How much it wrote is not known: no number at all.
      "large-1": { input: 3, cacheRead: 40, cacheWrite: 9, cacheWrite5m: 9, cacheWrite1h: 0 },
    });
    expect(lines.every((l) => l.partial)).toBe(true);
  });

  test("with nothing known there is no line, and an answer of zeros takes nothing back", () => {
    const silent = new UsageTally("claude", "small");
    silent.spawning();
    hear(silent, INIT, answer({}, { usage: { input_tokens: 0, output_tokens: 0 } }));
    expect(silent.lines(OF)).toEqual([]);
    const crashed = new UsageTally("claude");
    crashed.spawning();
    hear(crashed, INIT, said("m1", { input_tokens: 8 }), answer({ "small-1": model(0, 0) }));
    expect(crashed.lines(OF)).toMatchObject([{ tokens: { input: 8 }, partial: true }]);
  });

  test("a CLI that tells each answer alone is added up, by the model it said", () => {
    const tally = new UsageTally("codex", "asked-1");
    tally.spawning();
    const tokens = { input: 4, cacheRead: 2, cacheWrite: 0, output: 1 };
    tally.hear({ kind: "result", result: { ok: true, tokens } });
    tally.again();
    tally.hear({ kind: "result", result: { ok: true, tokens } });
    const [line] = tally.lines(OF);
    expect(line).toMatchObject({ cli: "codex", model: "asked-1", tokens: { input: 8, output: 2 } });
    expect(line?.partial).toBeUndefined();
  });

  test("a total that leaves out what a message told is told as partial", () => {
    const tally = new UsageTally("claude");
    tally.spawning();
    hear(tally, INIT, answer({ "small-1": model(10, 5) }));
    tally.again();
    hear(tally, said("m2", { input_tokens: 500 }), answer({ "small-1": model(11, 5) }));
    // And what the message told is not given up for it.
    expect(tally.lines(OF)).toMatchObject([{ tokens: { input: 510, output: 5 }, partial: true }]);
  });

  test("a model's name on Google Cloud is kept, and an address is no model", () => {
    const tally = new UsageTally("claude");
    tally.spawning();
    const names = ["claude-a-4-5@20251001", "claude-b-4-1@default[1m]", "someone@example.com"];
    hear(tally, answer(Object.fromEntries(names.map((name) => [name, model(1, 1)]))));
    expect(tally.lines(OF).map((l) => l.model)).toEqual([...names.slice(0, 2), null]);
  });

  test("an old Claude Code, with no total by model, is told as partial", () => {
    const tally = new UsageTally("claude");
    tally.spawning();
    hear(tally, INIT, answer(undefined));
    expect(tally.lines(OF)).toMatchObject([{ model: "small-1", partial: true }]);
  });

  test("what does not look like a model's name is not written", () => {
    const tally = new UsageTally("claude");
    tally.spawning();
    hear(tally, answer({ "/a/path": model(1, 1), "two words": model(2, 2) }));
    expect(tally.lines(OF)).toMatchObject([{ model: null, tokens: { input: 3, output: 3 } }]);
  });
});

describe("the files it goes to", () => {
  let home: Awaited<ReturnType<typeof tempHome>>;
  let dir: string;
  let warned: string[];
  let logger: Logger;
  beforeEach(async () => {
    home = await tempHome("dpn-usage-");
    dir = join(home.home, "usage");
    warned = [];
    logger = { ...silentLogger, warn: (text) => warned.push(text) };
  });
  afterEach(() => home.cleanup());

  const line = (runId: string): UsageLine => ({
    v: 1,
    key: `${runId}/small-1`,
    execution: runId,
    source: "nanobot",
    runId,
    cli: "claude",
    model: "small-1",
    at: "2030-01-02T03:04:05.000Z",
    tokens: { input: 1 },
  });
  const files = async () => (await readdir(dir)).sort();
  const text = (name: string) => Bun.file(join(dir, name)).text();
  const ids = async () => {
    const all = await Promise.all((await files()).map(text));
    return all.flatMap((one) =>
      one
        .split("\n")
        // Two writers may leave an empty line between theirs, which a reader skips.
        .filter(Boolean)
        .map((each) => JSON.parse(each).runId as string),
    );
  };

  test.skipIf(process.platform === "win32")(
    "the folder and the file are this account's alone, also once they were open to others",
    async () => {
      const log = new UsageLog({ dir, logger });
      log.add([line("a")]);
      await log.flush();
      const path = join(dir, "headless-000001.jsonl");
      const mode = async (at: string) => (await stat(at)).mode & 0o777;
      expect([await mode(dir), await mode(path)]).toEqual([0o700, 0o600]);
      await chmod(path, 0o644);
      log.add([line("b")]);
      await log.flush();
      expect(await mode(path)).toBe(0o600);
      expect(await ids()).toEqual(["a", "b"]);
    },
  );

  test("runs that end at once lose no line and mix none, from two writers too", async () => {
    const logs = [new UsageLog({ dir, logger }), new UsageLog({ dir, logger })];
    const wanted = Array.from({ length: 400 }, (_, i) => `r${i}`);
    for (const [i, id] of wanted.entries()) logs[i % 2]?.add([line(id)]);
    await Promise.all(logs.map((log) => log.flush()));
    expect((await ids()).sort()).toEqual(wanted.sort());
  });

  test("a full file is left as it is and the next begins; past the most, the oldest goes", async () => {
    const log = new UsageLog({ dir, logger, maxBytes: 1, maxFiles: 3 });
    for (const id of ["a", "b", "c", "d", "e"]) {
      log.add([line(id)]);
      await log.flush();
    }
    expect(await files()).toEqual([3, 4, 5].map((n) => `headless-00000${n}.jsonl`));
    expect(await ids()).toEqual(["c", "d", "e"]);
    // Another start of the node goes on from there.
    const next = new UsageLog({ dir, logger, maxBytes: 1, maxFiles: 3 });
    next.add([line("f")]);
    await next.flush();
    expect(await ids()).toEqual(["d", "e", "f"]);
  });

  test("files go on past the number that fills the name, and the oldest still goes", async () => {
    await mkdir(dir, { mode: 0o700 });
    for (const n of [999998, 999999]) await writeFile(join(dir, `headless-${n}.jsonl`), "\n");
    const log = new UsageLog({ dir, logger, maxBytes: 1, maxFiles: 2 });
    for (const id of ["a", "b", "c"]) {
      log.add([line(id)]);
      await log.flush();
    }
    expect(await files()).toEqual(["headless-1000001.jsonl", "headless-1000002.jsonl"]);
    expect(await ids()).toEqual(["b", "c"]);
  });

  test("what the disk refuses is told once, throws nothing and is written later", async () => {
    await writeFile(dir, "in the way");
    const log = new UsageLog({ dir, logger });
    for (const id of ["a", "b", "c"]) {
      log.add([line(id)]);
      await Bun.sleep(20);
    }
    expect(warned).toEqual(["token counts cannot be written now; the newest wait in memory"]);
    await rm(dir);
    log.add([line("d")]);
    await log.flush();
    expect(await ids()).toEqual(["a", "b", "c", "d"]);
  });

  test("past the most that may wait the oldest are dropped, and that is told", async () => {
    const log = new UsageLog({ dir, logger });
    log.add(Array.from({ length: 1005 }, (_, i) => line(`r${i}`)));
    await log.flush();
    expect(await ids()).toHaveLength(1000);
    expect(warned).toEqual(["token counts were dropped: too many waited"]);
  });

  test("past the most while the disk refuses, each line is written, waits or is told as lost", async () => {
    await writeFile(dir, "in the way");
    const told: unknown[] = [];
    const log = new UsageLog({ dir, logger: { ...logger, warn: (_, f) => told.push(f?.lines) } });
    log.add([line("first")]);
    log.add(Array.from({ length: 1005 }, (_, i) => line(`r${i}`)));
    await log.flush();
    expect(told.at(-1)).toBe(1006);
  });

  test("a line that comes just as the writer ends is written, and none is told as lost", async () => {
    for (let after = 0; after < 16; after++)
      for (const flushed of [false, true]) {
        const written: string[] = [];
        const log = new UsageLog({ dir, logger });
        log["append"] = async (lines: string) => void written.push(lines);
        log.add([line("a")]);
        for (let i = 0; i < after; i++) await Promise.resolve();
        log.add([line("b")]);
        if (flushed) await log.flush();
        else await Bun.sleep(0);
        expect(written.join("")).toContain('"runId":"b"');
      }
    expect(warned).toEqual([]);
  });

  test("half a line left by a crash spoils no other", async () => {
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "headless-000001.jsonl"), '{"v":1,"key":"cut');
    const log = new UsageLog({ dir, logger });
    log.add([line("a")]);
    await log.flush();
    const [, second] = (await text("headless-000001.jsonl")).split("\n");
    expect(JSON.parse(second ?? "")).toEqual(line("a"));
  });

  test.skipIf(process.platform === "win32")("a link in its place is not followed", async () => {
    await mkdir(dir, { mode: 0o700 });
    const other = join(home.home, "other");
    await writeFile(other, "");
    await symlink(other, join(dir, "headless-000001.jsonl"));
    const log = new UsageLog({ dir, logger });
    log.add([line("a")]);
    await log.flush();
    expect(await Bun.file(other).text()).toBe("");
    expect(warned).toHaveLength(2);
  });
});
