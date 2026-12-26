import { expect, test } from "bun:test";
import { MAX_TURN_FILES_BYTES, MAX_TURN_TEXT_BYTES, type TurnFile } from "@devpit/protocol";
import { TurnFiles } from "../src/turn-files.ts";

const part = (turnId: string, data: Buffer, at = 0, fileId = "f"): TurnFile => ({
  v: 1,
  type: "turn.file",
  turnId,
  fileId,
  part: at,
  data: data.toString("base64"),
});
const ref = (bytes: number, parts = 1) => ({
  fileId: "f",
  name: "a.txt",
  mediaType: "text/plain" as const,
  bytes,
  parts,
});

test("parts are put together by their number, whatever their order, and given once", () => {
  const files = new TurnFiles();
  files.keep(part("t", Buffer.from("world"), 1));
  files.keep(part("t", Buffer.from("hello "), 0));
  const taken = files.take("t", [ref(11, 2)]);
  expect("text" in taken && taken.text).toContain("hello world");
  expect(files.take("t", [ref(11, 2)])).toEqual({ missing: "f" });
});

test("a part sent twice, or one past the most a turn takes, leaves none of the document", () => {
  const files = new TurnFiles();
  files.keep(part("t", Buffer.from("a")));
  files.keep(part("t", Buffer.from("b")));
  expect(files.take("t", [ref(1)])).toEqual({ missing: "f" });
  files.keep(part("t", Buffer.alloc(MAX_TURN_FILES_BYTES, "a")));
  files.keep(part("t", Buffer.from("b"), 1));
  expect(files.take("t", [ref(MAX_TURN_FILES_BYTES + 1, 2)])).toEqual({ missing: "f" });
});

test("text past its most is no text, whatever its turn said", () => {
  const files = new TurnFiles();
  files.keep(part("t", Buffer.alloc(MAX_TURN_TEXT_BYTES + 1, "a")));
  expect(files.take("t", [ref(MAX_TURN_TEXT_BYTES + 1)])).toEqual({ missing: "f" });
});

test("what waits is bounded: the oldest document goes first, another turn's stays", () => {
  const files = new TurnFiles();
  files.keep(part("old", Buffer.from("old")));
  for (let i = 0; i < 4; i++) files.keep(part(`t${i}`, Buffer.alloc(MAX_TURN_FILES_BYTES)));
  expect(files.take("old", [ref(3)])).toEqual({ missing: "f" });
  files.keep(part("a", Buffer.from("one")));
  files.keep(part("b", Buffer.from("two")));
  files.forget("a");
  expect("text" in files.take("b", [ref(3)])).toBe(true);
});
