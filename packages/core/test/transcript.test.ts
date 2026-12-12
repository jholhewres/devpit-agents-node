import { afterEach, beforeEach, expect, test } from "bun:test";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { lastReplies, linesFromEnd } from "@devpit/node-core";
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
