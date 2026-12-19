import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { lastReplies, linesFromEnd } from "@devpit/node-core";
import { Readings } from "../src/memory/cloud.ts";
import { inputAtRest, inputText, worksBehind } from "../src/sessions/close.ts";
import { interruptedAt, wasPrompted } from "../src/sessions/transcript.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let path: string;
beforeEach(async () => {
  home = await tempHome("dpn-transcript-");
  path = join(home.home, "t.jsonl");
});
afterEach(() => home.cleanup());

async function read(text: string, pieceBytes: number): Promise<string[]> {
  await writeFile(path, text);
  const lines: string[] = [];
  for await (const line of linesFromEnd(path, { pieceBytes, lineBytes: 1000 })) lines.push(line);
  return lines;
}

test("a file's lines come last first, however it is cut into pieces", async () => {
  expect(await read("", 64)).toEqual([]);
  for (const text of ["one", "one\n", "\n", "\n\na\n", "one\ntwo três ção 🙂\n\nfour 🙂🙂\nfive"])
    for (const size of [1, 2, 3, 5, 7, 64, 1000])
      expect(await read(text, size)).toEqual(text.split("\n").filter(Boolean).reverse());
});

test.if(process.platform === "linux")(
  "a folder above changed for a link is not followed",
  async () => {
    const other = join(home.home, "other");
    await mkdir(other);
    await writeFile(join(other, "t.jsonl"), "theirs\n");
    await symlink(other, join(home.home, "p"));
    const file = join(home.home, "p", "t.jsonl");
    await expect(linesFromEnd(file).next()).rejects.toThrow("no longer where it was");
    expect(await new Readings().outside(file)).toBeUndefined();
    expect(await new Readings().outside(join(other, "t.jsonl"))).toBe(false);
  },
);

test("the last replies are found without reading what is far before them", async () => {
  const say = (text: string) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const call = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use" }] } });
  const result = JSON.stringify({ type: "user", message: { content: "y".repeat(200_000) } });
  const old = `${say("old")}\n`.repeat(100);
  // 20 MB before them, then what is wanted among large results and a line half written.
  const head = `${result}\n`.repeat(100);
  const end = [say("first"), result, call, say("second"), result, '{"type":"assistant","mess'];
  await writeFile(path, old + head + end.join("\n"));
  const from = performance.now();
  expect(await lastReplies(path, 2)).toEqual(["first", "second"]);
  expect(performance.now() - from).toBeLessThan(200);
  expect(await lastReplies(path, 1)).toEqual(["second"]);
  expect(await lastReplies(path, 2, 3)).toEqual(["fir", "sec"]);
  expect(lastReplies(join(home.home, "none"), 2)).rejects.toThrow();
});

test("abuse case: what is not a file of its own is not read, nor waited for", async () => {
  const fifo = join(home.home, "fifo.jsonl");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  await expect(lastReplies(fifo, 5)).rejects.toThrow("not a regular file");
  await writeFile(path, "x");
  const link = join(home.home, "link.jsonl");
  await symlink(path, link);
  await expect(lastReplies(link, 5)).rejects.toThrow("ELOOP");
}, 5000);

test("abuse case: a line too long is passed over, and one malformed hides no other", async () => {
  expect(await read(`one\n${"x".repeat(1001)}\ntwo`, 64)).toEqual(["two", "one"]);
  expect(await read(`${"x".repeat(1001)}\n${"y".repeat(1000)}\n`, 7)).toEqual(["y".repeat(1000)]);
  const reply = (content: unknown) => JSON.stringify({ type: "assistant", message: { content } });
  const huge = reply([{ type: "text", text: "never" }, ...Array(300_000).fill({})]);
  await writeFile(
    path,
    [
      reply([{ type: "text", text: "before" }]),
      huge,
      "null",
      '"assistant"',
      reply(null),
      reply([null, 1, { type: "text", text: 5 }]),
      reply([null, { type: "text", text: "after" }]),
      "\n".repeat(2_000_000),
    ].join("\n"),
  );
  let late = 0;
  let at = performance.now();
  const beat = setInterval(() => {
    late = Math.max(late, performance.now() - at - 5);
    at = performance.now();
  }, 5);
  expect(await lastReplies(path, 5)).toEqual(["before", "after"]);
  clearInterval(beat);
  expect(late).toBeLessThan(100);
});

test("a conversation ends in an interruption only when nothing came after it", async () => {
  const timestamp = "2026-12-12T21:22:50.100Z";
  const at = Date.parse(timestamp);
  const entry = (type: string, content: unknown, more = {}) =>
    JSON.stringify({ type, message: { content }, timestamp, ...more });
  const says = (text: string) => [{ type: "text", text }];
  const stopped = entry("user", says("[Request interrupted by user]"));
  const refused = entry("user", says("[Request interrupted by user for tool use]"));
  const note = JSON.stringify({ type: "last-prompt", lastPrompt: "x" });
  const of = async (...lines: string[]) => {
    await writeFile(path, `${lines.join("\n")}\n`);
    return interruptedAt(path);
  };
  const prompt = entry("user", "do it");
  const result = entry("user", [{ type: "tool_result", content: "[Request interrupted by user]" }]);
  expect(await of(prompt, stopped)).toBe(at);
  expect(await of(prompt, refused, note, '{"type":"user","mess')).toBe(at);
  expect(await of(stopped, entry("assistant", says("hi"), { isSidechain: true }))).toBe(at);
  expect(await of(stopped, entry("user", "a note", { isMeta: true }))).toBe(at);
  for (const after of [prompt, result, entry("assistant", says("[Request interrupted by user]"))])
    expect(await of(stopped, after, note)).toBeUndefined();
  // Said by a person, or with no time of its own: not the CLI's word.
  expect(
    await of(entry("user", says("[Request interrupted by user] what is this?"))),
  ).toBeUndefined();
  expect(
    await of(entry("user", says("[Request interrupted by user]"), { timestamp: 0 })),
  ).toBeUndefined();
  expect(await of(note)).toBeUndefined();
});

test("what Claude Code says below its input tells whether something of its own still runs", () => {
  const screen = (footer: string) => [
    "\u2193 to manage",
    "\u2500\u2500",
    "\u276f ",
    "\u2500\u2500",
    footer,
  ];
  expect(
    worksBehind(
      screen("  manual mode on \u00b7 1 shell \u00b7 \u2190 1 agent \u00b7 \u2193 to manage"),
    ),
  ).toBe(true);
  expect(worksBehind(screen("  manual mode on \u00b7 ? for shortcuts \u00b7 \u2190 1 agent"))).toBe(
    false,
  );
  expect(
    worksBehind(screen("  manual mode on \u00b7 /tasks to see subagents \u00b7 \u2190 1 agent")),
  ).toBe(false);
});

test("a message somebody sent in their own prompt is found: queued, beside a large image, not by a short word", async () => {
  const at = Date.parse("2026-12-19T12:00:00.000Z");
  const timestamp = "2026-12-19T12:00:01.000Z";
  const has = async (entry: object, text: string, shown?: string) => {
    await writeFile(path, `${JSON.stringify({ ...entry, timestamp })}\n`);
    return wasPrompted(path, text, at, shown);
  };
  const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
  const image = { type: "image", source: { data: "x".repeat(2 * 1024 * 1024) } };
  const long = "a message of some length";
  expect(await has(user([{ type: "text", text: `re${long}and mine` }, image]), long, "")).toBe(
    true,
  );
  expect(await has(user(`${long} and mine`), long)).toBe(false);
  const queued = { type: "queue-operation", operation: "enqueue", content: `${long}, and mine` };
  expect(await has(queued, long, "")).toBe(true);
  const back = JSON.stringify({ type: "queue-operation", operation: "popAll", timestamp });
  await writeFile(path, `${JSON.stringify({ ...queued, timestamp })}\n${back}\n`);
  expect(await wasPrompted(path, long, at, "")).toBe(false);
  // Taken in while the CLI worked, and another one taken back since.
  const lines = [
    { ...queued, timestamp },
    { ...queued, operation: "remove", reason: "absorbed_mid_turn", timestamp },
    { ...queued, content: "another", timestamp },
    { ...queued, operation: "popAll", content: "another", timestamp },
  ];
  await writeFile(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
  expect(await wasPrompted(path, long, at, "")).toBe(true);
  expect(await has(user("ok, let me"), "ok", "okxyz")).toBe(false);
  expect(await has(user("okxyz and more"), "ok", "okxyz")).toBe(true);
});

test("what the input holds is read while the CLI works, and its own example is nothing", () => {
  const rule = "─".repeat(40);
  const box = (row: string, below = "") => [rule, row, rule, `  manual mode on${below}`];
  const works = box("❯ delete the", " · esc to interrupt");
  expect(inputText(works)).toBe("delete the");
  expect(inputAtRest(works)).toBeUndefined();
  // As 2.1.353 draws them.
  const shell = (row: string) => [rule, row, rule, "  ! for shell mode"];
  expect(inputText(shell("! ls"))).toBe("! ls");
  expect(inputText(shell("! "))).toBe("!");
  expect(inputText(shell("❯ "))).toBe("");
  expect(inputText([rule, "❯ ", "  second row", rule, "  auto mode on"])).toBe("second row");
  for (const row of ["❯ ", '❯ Try "fix lint errors"']) {
    expect(inputText(box(row))).toBe("");
    expect(inputAtRest(box(row))).toBe("");
  }
  expect(inputText(["no box"])).toBeUndefined();
});
