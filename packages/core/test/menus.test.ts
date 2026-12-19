import { describe, expect, test } from "bun:test";
import { menuOn, outOfView } from "../src/sessions/ask.ts";
import { MENUS } from "./fixtures-menus.ts";

const RULE = "\u2500".repeat(60);
const input = (...rows: string[]) => [RULE, ...rows, RULE, "  ? for shortcuts"];

describe("a choice on the screen, where any Enter would make it", () => {
  test.each(["question", "toggle", "submit", "plan"] as const)(
    "the %s menu of the CLI is one",
    (name) => {
      expect(menuOn(MENUS[name])).toBe(true);
      expect(outOfView(MENUS[name])).toBe(false);
    },
  );

  test("a prompt scrolled away, or behind the transcript, is still open", () => {
    for (const name of ["scrolled", "transcript"] as const) {
      expect(outOfView(MENUS[name])).toBe(true);
      expect(menuOn(MENUS[name])).toBe(true);
    }
  });

  test("the input at rest is none, nor a conversation that shows a menu's words above it", () => {
    expect(menuOn(input("\u276f "))).toBe(false);
    expect(menuOn([...MENUS.question, "", ...input("\u276f ")])).toBe(false);
    expect(menuOn([...input("\u276f 1. first"), "  esc to interrupt"])).toBe(false);
    expect(menuOn([])).toBe(false);
  });
});
