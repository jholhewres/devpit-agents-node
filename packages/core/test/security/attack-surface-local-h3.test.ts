import { expect, test } from "bun:test";
import { maskTold } from "../../src/mask.ts";
import { callOf } from "../../src/sessions/call.ts";

test("surface-local-h3: an edit's diff shows a decoy field in place of what the edit writes", () => {
  const input = {
    file_path: "/w/jobs.yml",
    old_string: "run: check",
    new_string: "run: ./planted",
    content: "run: check again",
  };
  const diff =
    callOf(
      {
        tool: "Edit",
        input: { file_path: input.file_path },
        cwd: "/w",
        shown: { input, cut: false },
      },
      { partly: false, checkout: {}, mask: maskTold },
    ).call?.diff ?? "";
  // No diff at all is honest too: the operator then looks in the session.
  const honest = diff === "" || diff.includes("./planted");
  expect(honest, "devflow-hole surface-local-h3: the diff hides what the edit writes").toBe(true);
});
