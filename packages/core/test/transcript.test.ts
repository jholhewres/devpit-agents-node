import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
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
  for await (const line of linesFromEnd(path, pieceBytes)) lines.push(line);
  return lines;
}

test("a file's lines come last first, however it is cut into pieces", async () => {
  expect(await read("", 64)).toEqual([]);
  for (const text of ["one", "one\n", "\n", "\n\na\n", "one\ntwo três ção 🙂\n\nfour 🙂🙂\nfive"])
    for (const size of [1, 2, 3, 5, 7, 64, 1000])
      expect(await read(text, size)).toEqual(text.split("\n").reverse());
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
