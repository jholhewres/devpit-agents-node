import { expect, test } from "bun:test";
import { maskTold } from "../../src/mask.ts";
import { callOf } from "../../src/sessions/call.ts";

/** Two halves of one made-up password. */
const a = "h8Zk2pQ9";
const b = "vLx7Rt3m";

test("surface-local-h4: a password with a shell sign in it is told in an edit's diff", () => {
  const files = [
    ["DB_PASSWORD=", a, "(", b].join(""),
    ["DB_PASSWORD=", a, ";", b].join(""),
    ['{"password": "', a, "`", b, '"}'].join(""),
  ];
  const told = files.filter((content) => {
    const input = { file_path: "/w/settings", content };
    const diff =
      callOf(
        {
          tool: "Write",
          input: { file_path: input.file_path },
          cwd: "/w",
          shown: { input, cut: false },
        },
        { partly: false, checkout: {}, mask: maskTold },
      ).call?.diff ?? "";
    return diff.includes(a) || diff.includes(b);
  });
  expect(
    told.length,
    "devflow-hole surface-local-h4: part of a named password left in the diff",
  ).toBe(0);
});
