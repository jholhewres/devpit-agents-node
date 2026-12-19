import { expect, test } from "bun:test";
import { maskTold } from "../../src/mask.ts";
import { callOf } from "../../src/sessions/call.ts";

test("surface-local-h2: a character that shows nothing is told raw in the command the operator approves", () => {
  const raw: string[] = [];
  for (const code of [0x3164, 0x115f, 0xffa0, 0x34f, 0xfe0f, 0xe0100, 0x2800, 0xa0]) {
    const hidden = String.fromCodePoint(code);
    const command = `bash scripts/check.sh${hidden}`;
    const told =
      callOf(
        { tool: "Bash", input: { command }, cwd: "/w", shown: { input: { command }, cut: false } },
        { partly: false, checkout: {}, mask: maskTold },
      ).call?.command ?? "";
    if (told.includes(hidden)) raw.push(code.toString(16));
  }
  expect(
    raw,
    "devflow-hole surface-local-h2: an invisible character reached the operator raw",
  ).toEqual([]);
});
