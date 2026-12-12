import { expect, test } from "bun:test";
import { withoutMentions } from "../src/claude/mentions.ts";

test("abuse case: no @ that may begin a mention is left for the CLI to read as a file", () => {
  const before = ["", " ", "\n", "\t", " ", "﻿", "​", " ", "。", "é", "=", "/", "["];
  for (const start of before)
    expect(withoutMentions(`${start}@~/.netrc`)).toBe(`${start}\\@~/.netrc`);
  expect(withoutMentions('see @"a b" and @@x')).toBe('see \\@"a b" and \\@\\@x');
});

test("an address, what is in quotes and what is escaped already stay as they are", () => {
  const text = "Write to ana.b+c@example.com, add `@types/node` (@ana) and \\@x.";
  expect(withoutMentions(text)).toBe(text);
});
