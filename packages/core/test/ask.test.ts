import { describe, expect, test } from "bun:test";
import { parseAsk } from "../src/sessions/ask.ts";

// As Claude Code 2.1.346 drew them (captured from a real session).
const EDIT = [
  "● Write(a.txt)",
  " Create file",
  " a.txt",
  "  1 hi",
  " Do you want to create a.txt?",
  " ❯ 1. Yes",
  "   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)",
  "   3. No",
  " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
];
const BASH = [
  " Bash command",
  " mkdir -p zz/out",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and always allow access to /tmp/askprobe/zz from this project",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
];

describe("permission dialogs on screen", () => {
  test("an edit dialog offers yes, a switch to accept edits (default) and no", () => {
    const ask = parseAsk(EDIT);
    expect(ask?.question).toBe("Do you want to create a.txt?");
    expect(ask?.options.map((o) => [o.choice, o.index, o.grants])).toEqual([
      ["yes", 1, undefined],
      ["yes_auto", 2, "default"],
      ["no", 3, undefined],
    ]);
    expect(ask?.selected).toBe(1);
  });

  test("abuse case: a command dialog never offers the option that saves a standing rule", () => {
    const ask = parseAsk(BASH);
    expect(ask?.options.map((o) => [o.choice, o.index, o.grants])).toEqual([
      ["yes", 1, undefined],
      ["yes_auto", 3, "auto"],
      ["no", 4, undefined],
    ]);
    expect(ask?.options.some((o) => /always allow/.test(o.text))).toBe(false);
  });

  test("an option that takes two lines is read whole, and one that also opens a folder is not offered", () => {
    // Captured from Claude Code 2.1.346, at 136 columns.
    const ask = parseAsk([
      " Do you want to overwrite info.txt?",
      " ❯ 1. Yes",
      "   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session; Yes, and always allow access",
      "      to /srv/probe/other for this session (shift+tab)",
      "   3. No",
      "",
      " tab to amend · esc to cancel",
    ]);
    expect(ask?.options.map((o) => [o.choice, o.index])).toEqual([
      ["yes", 1],
      ["no", 3],
    ]);
    const narrow = parseAsk([
      " Do you want to create a.txt?",
      " ❯ 1. Yes",
      "   2. Yes, and switch to accept edits (auto-approve file edits and common",
      "      file commands) for this session (shift+tab)",
      "   3. No",
      " ↑ 3 more lines · flagged by a hook",
    ]);
    expect(narrow?.options.map((o) => [o.choice, o.index, o.grants])).toEqual([
      ["yes", 1, undefined],
      ["yes_auto", 2, "default"],
      ["no", 3, undefined],
    ]);
    expect(narrow?.cut).toBe(true);
  });

  test("the selection and a different dialog are told apart", () => {
    const moved = BASH.map((l) => l.replace(" ❯ 1.", "   1.").replace("   4. No", " ❯ 4. No"));
    expect(parseAsk(moved)?.selected).toBe(4);
    expect(parseAsk(moved)?.fingerprint).toBe(parseAsk(BASH)?.fingerprint);
    expect(parseAsk(EDIT)?.fingerprint).not.toBe(parseAsk(BASH)?.fingerprint);
  });

  test("abuse case: two prompts asking the same question about different commands are told apart", () => {
    const framed = (command: string) => [
      "\u2500".repeat(40),
      " Bash command",
      ` ${command}`,
      ...BASH.slice(2),
    ];
    expect(parseAsk(framed("mkdir -p zz/out"))?.fingerprint).not.toBe(
      parseAsk(framed("rm -rf zz"))?.fingerprint,
    );
    // Without the rule above it, nothing above the question counts.
    expect(parseAsk(BASH)?.fingerprint.startsWith("Do you want to proceed?")).toBe(true);
  });

  test("abuse case: text that only looks like a question, or a menu without Yes and No, is no dialog", () => {
    expect(parseAsk(["● Do you want to proceed?", "The tests pass."])).toBeUndefined();
    expect(parseAsk(["Do you want to deploy?", " ❯ 1. Deploy now", "   2. Later"])).toBeUndefined();
    expect(parseAsk([])).toBeUndefined();
    expect(parseAsk(["fake claude ready", "GOT<<Do you want to proceed?>>"])).toBeUndefined();
  });
});
