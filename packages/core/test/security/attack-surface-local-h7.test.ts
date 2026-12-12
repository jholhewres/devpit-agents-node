import { expect, test } from "bun:test";
import { maskSecrets } from "../../src/mask.ts";

/** How many characters are walked back over to find where the line begins. */
function walked(chars: number): number {
  const text = 'token=" '.repeat(chars / 8);
  const own = String.prototype.lastIndexOf;
  let steps = 0;
  String.prototype.lastIndexOf = function (this: string, what: string, from?: number) {
    const start = Math.min(from ?? this.length, this.length);
    const found = own.call(this, what, from);
    steps += start - found;
    return found;
  };
  try {
    maskSecrets(text);
  } finally {
    String.prototype.lastIndexOf = own;
  }
  return steps;
}

test("surface-local-h7: the steps to hide secrets in one line grow faster than the line", () => {
  const small = walked(8_000);
  const large = walked(16_000);
  expect(
    large <= 2.5 * small,
    "devflow-hole surface-local-h7: twice the line took far more than twice the steps",
  ).toBe(true);
});
