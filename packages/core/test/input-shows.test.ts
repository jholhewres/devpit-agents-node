import { expect, test } from "bun:test";
import { foldOf, inputShows } from "../src/sessions/close.ts";

const rule = "─".repeat(40);
const box = (...rows: string[]) => ["● an answer", rule, ...rows, rule, "  auto mode on"];

test("the input shows a text when every line of it is there, broken where the box ends", () => {
  expect(inputShows(box("❯\u00a0one"), "one")).toBe(true);
  expect(
    inputShows(
      box("❯ a line too", "  long", "", "    indented"),
      "a line too long\n\n  indented\n",
    ),
  ).toBe(true);
  expect(inputShows(box("❯ averylong", "  word"), "averylongword")).toBe(true);
});

test("the Enter that was lost may be a newline after the text", () => {
  expect(inputShows(box("❯ one", "", "  two", ""), "one\n\ntwo")).toBe(true);
});

test("a long paste the CLI folds is known by how it showed once pasted, and only alone", () => {
  const four = "a\nb\nc\nd";
  const first = "[Pasted text #1 +3 lines]";
  expect(foldOf(box(`❯ ${first}`), four)).toBe(first);
  expect(foldOf(box("❯ [Pasted text #5]"), "word ".repeat(200))).toBe("[Pasted text #5]");
  expect(inputShows(box(`❯\u00a0${first}`, ""), four, first)).toBe(true);
  // Another paste with as many lines has another number, and a short text has none.
  expect(inputShows(box("❯ [Pasted text #2 +3 lines]"), four, first)).toBe(false);
  expect(inputShows(box(`❯ ${first}`), four)).toBe(false);
  expect(foldOf(box("❯ [Pasted text #5]"), "ok")).toBeUndefined();
  for (const rows of [
    ["❯ [Pasted text #1 +4 lines]"],
    ["❯ [Pasted text #1]"],
    [`❯ ${first} mine`],
    [`❯ mine ${first}`],
    [`❯ ${first}`, "  mine"],
    [`❯ ${first}[Pasted text #2 +3 lines]`],
    ["❯ [...Truncated text #1 +3 lines...]"],
    ["❯"],
  ]) {
    expect(foldOf(box(...rows), four)).toBeUndefined();
    expect(inputShows(box(...rows), four, first)).toBe(false);
  }
});

test("abuse case: anything else in the input is not the text", () => {
  for (const rows of [
    ["❯ one and more"],
    ["❯ on"],
    ["❯ one", "  two"],
    ["❯ one", "", ""],
    ["❯ two one"],
    ["❯"],
    ["❯ [Pasted text #1 +9 lines]"],
  ])
    expect(inputShows(box(...rows), "one")).toBe(false);
  expect(inputShows(box("❯ "), " ")).toBe(false);
  // A menu, a turn at work and a prompt sent before are no input at rest.
  expect(inputShows([rule, " Trust this folder?", " ❯ one", " enter to confirm"], "one")).toBe(
    false,
  );
  expect(inputShows([...box("❯ one"), "  esc to interrupt"], "one")).toBe(false);
  expect(inputShows(["❯ one", "", ...box("❯ ")], "one")).toBe(false);
});
