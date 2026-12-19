import { expect, test } from "bun:test";
import { inputShows } from "../src/sessions/close.ts";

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
