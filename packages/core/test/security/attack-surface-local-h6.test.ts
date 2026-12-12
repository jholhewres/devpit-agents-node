import { expect, test } from "bun:test";
import { type Mask, maskSecrets } from "../../src/mask.ts";
import { callOf } from "../../src/sessions/call.ts";

test("surface-local-h6: a known secret of several lines is told in an edit's diff", () => {
  const held = ["first-line-of-mine", "second-line-of-mine"].join("\n");
  const mask: Mask = (text, as) => maskSecrets(text, { known: [held], as });
  const input = { file_path: "/w/notes", content: `before\n${held}\nafter\n` };
  const diff =
    callOf(
      {
        tool: "Write",
        input: { file_path: input.file_path },
        cwd: "/w",
        shown: { input, cut: false },
      },
      { partly: false, checkout: {}, mask },
    )?.diff ?? "";
  expect(
    diff.includes("second-line-of-mine"),
    "devflow-hole surface-local-h6: a secret the node keeps left in the diff",
  ).toBe(false);
});
