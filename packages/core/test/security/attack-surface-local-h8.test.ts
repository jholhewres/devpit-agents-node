import { expect, test } from "bun:test";
import { parseAsk } from "../../src/sessions/ask.ts";

/** The quickest of a few readings of a question over one line of `n` spaces. */
function best(n: number): number {
  const screen = [" Do you want to proceed?", " ".repeat(n)];
  let quickest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const from = performance.now();
    parseAsk(screen);
    quickest = Math.min(quickest, performance.now() - from);
  }
  return quickest;
}

test("surface-local-h8: a line of spaces under a question takes far longer than its length", () => {
  best(1_000);
  const small = best(10_000);
  const large = best(40_000);
  // Read in linear time, both are noise.
  const noise = 5;
  expect(
    large <= Math.max(8 * small, noise),
    "devflow-hole surface-local-h8: four times the spaces took far more than four times as long",
  ).toBe(true);
}, 120_000);
