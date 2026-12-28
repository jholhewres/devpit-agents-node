import { expect, test } from "bun:test";
import { holdScreen, noSignal, sayScreen, withoutAccount } from "../src/sessions/held-screen.ts";

const HEADER = [
  " ▐▛███▜▌   Claude Code v2.1.358",
  "▝▜█████▛▘  Opus 5.6 · Claude Max · Acme Holdings",
  "  ▘▘ ▝▝    ~/work/app",
  "",
];
const PRIVATE = /ana|silva|exam|ple\.com|Acme|Holdings|Maria/i;

test.each([
  [["Signed as ana.silva+x@mail.example.com"]],
  [["Claude Max · ana@exam", "ple.com's Organization"]],
  [["Signed as ana@", "example.com"]],
  [["Claude Max · Acme", "Holdings"]],
  [["from ana.silva@163.", "com on this computer"]],
  [["from ana.silva@163", ".com on this computer"]],
  [["Login method: Claude Pro account", "Acme Holdings"]],
  [["Organization: Acme", "Holdings · ana@", "example.com"]],
  [["Opus 5.6 · Claude Max", "Organization: Acme"]],
  [["Welcome back Maria Silva!"]],
  [["╭─── Claude Code v2.1.358 ───╮", "│ Welcome back Maria! │", "│ Acme Holdings │", "╰──╯"]],
])("abuse case: the account in %j does not leave the computer", (shown) => {
  const lines = [...HEADER, ...shown, "", "Choose an option"];
  for (const text of [sayScreen("unknown", lines), withoutAccount(lines).join("\n")])
    expect(text).not.toMatch(PRIVATE);
});

test("what a screen asks is told, the account left out", () => {
  const lines = [...HEADER, "Signed as ana@example.com now", "Choose an option", "❯ 1. Yes"];
  const text = sayScreen("unknown", lines);
  expect(text).toContain("Signed as [e-mail]");
  expect(text).toContain("Choose an option\n❯ 1. Yes");
});

test.each([
  [["Login successful. Press Enter to continue…"]],
  [["Logged in as ana@example.com"]],
  [["https://claude.ai/oauth/autho", "rize?code=ABC-123"]],
  [["Paste code", "here if prompted > ABC-123"]],
  [["First, sign in at the URL below", "Enter this code on the page: ABC-123"]],
  [["here if prompted > ABC-123"]],
  [["Your OAuth token:", "sk-ant-oat01-ABC-123"]],
  [["Choose the text style", "Select login method:", "ABC-123"]],
])("abuse case: %j is a login's screen, told without its text", (lines) => {
  const { kind } = holdScreen(lines, undefined);
  expect(kind).toBe("login");
  expect(sayScreen(kind, lines)).not.toContain("ABC-123");
  expect(withoutAccount(lines)).toEqual([]);
});

test("a CLI with no sign of itself is told of without its screen", () => {
  expect(noSignal(1, false).question).toContain("look at the session's terminal");
});

test("abuse case: however narrow the terminal, the account does not leave the computer", () => {
  const screen = [
    "Opus 5.6 · Claude Max · ana.silva@example.com's Organization Acme Holdings",
    "",
    "Signed in with ana.silva@mail.example.com on this computer",
    "",
    "Choose an option",
  ];
  for (let wide = 12; wide <= 80; wide++) {
    const lines = screen.flatMap((l) => l.match(new RegExp(`.{1,${wide}}`, "gu")) ?? [""]);
    for (const text of [sayScreen("unknown", lines), withoutAccount(lines).join("\n")])
      expect([wide, text.match(/ana|silva|exam|mple|Acme|Hold|ings/i)]).toEqual([wide, null]);
  }
});

test("abuse case: a box cut at its top, an address cut short and a key are left out", () => {
  const box = ["│ ana@exam        │ Tips │", "│ ple.com's Acme  │ Run  │", "╰──╯"];
  const said = withoutAccount([
    ...box,
    "",
    "from ana.silva@examp… now",
    "",
    "key sk-ant-api03-X…yz",
  ]);
  expect(said.filter(Boolean)).toEqual(["key [key]"]);
});

test("what only looks like the account is told", () => {
  const lines = ["The Claude process exited with code 1", "", "npm i @types/node left-pad@1.3.0"];
  expect(withoutAccount(lines)).toEqual(lines);
});

test("abuse case: a very long line does not hold the node", () => {
  const began = performance.now();
  for (const run of [" ", "─", "a", "a@", "a.", "a@a.1", "sk-ant-"])
    withoutAccount([`a${run.repeat(100_000)}a`]);
  expect(performance.now() - began).toBeLessThan(2000);
});

test("a long screen is given whole: who tells it reads it before it is cut", () => {
  const lines = Array.from({ length: 80 }, (_, i) => `${i} ${"words of a screen ".repeat(4)}`);
  const text = sayScreen("unknown", lines);
  expect(text.length).toBeGreaterThan(3000);
  expect(text).toContain("79 words");
});
