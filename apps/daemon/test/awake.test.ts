import { expect, test } from "bun:test";
import { awake } from "../src/awake.ts";

test("a wait leaves out what the computer slept", () => {
  let now = 0;
  const waited = awake(() => now);
  now += 1000;
  expect(waited()).toBe(1000);
  now += 8 * 60 * 60 * 1000;
  expect(waited()).toBe(21_000);
  now -= 5000;
  expect(waited()).toBe(21_000);
  now += 500;
  expect(waited()).toBe(21_500);
});
