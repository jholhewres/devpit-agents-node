import { expect, test } from "bun:test";
import { holdScreen, noSignal, sayScreen } from "../src/sessions/held-screen.ts";

const HEADER = [
  " ▐▛███▜▌   Claude Code v2.1.358",
  "▝▜█████▛▘  Opus 5.6 · Claude Max · Acme Holdings",
  "  ▘▘ ▝▝    ~/work/app",
];

test("abuse case: the account a screen shows does not leave the computer", () => {
  const lines = [...HEADER, "Signed as ana.silva+x@mail.example.com", "Choose an option"];
  const told = [noSignal(1, true, lines).question, sayScreen("unknown", lines)];
  for (const text of told) {
    expect(text).toContain("Signed as [e-mail]");
    expect(text).toContain("Choose an option");
    expect(text).not.toMatch(/ana\.silva|example\.com|Acme/);
  }
});

test("the end of a login is a login's screen, told without its text", () => {
  for (const line of [
    "Login successful. Press Enter to continue…",
    "Logged in as ana@example.com",
  ]) {
    expect(holdScreen([line], undefined).kind).toBe("login");
    const { question } = noSignal(1, false, [...HEADER, line, "code ABC-123"]);
    expect(question).not.toMatch(/ana|ABC-123|Acme/);
    expect(question).toContain("look at the session's terminal");
  }
});
