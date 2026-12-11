import { expect, test } from "bun:test";
import { detectClaude, type Exec } from "@devpit/node-core";

// The CLI's own output, as exec returns it: digits only, no dot, exit 0.
const digitsOnly =
  (n: number): Exec =>
  async (cmd) => ({
    code: 0,
    stdout: cmd[1] === "--version" ? "7".repeat(n) : "{}",
    stderr: "",
    timedOut: false,
  });

async function cost(n: number): Promise<number> {
  const started = performance.now();
  await detectClaude({ claudeBin: "/opt/fake/claude", env: {}, exec: digitsOnly(n) });
  return performance.now() - started;
}

test("devflow h3: parsing a CLI version grows linearly with its output", async () => {
  await cost(2_000);
  const small = await cost(8_000);
  const large = await cost(32_000);
  const ratio = large / Math.max(small, 0.05);
  expect(
    ratio <= 8
      ? "linear"
      : `devflow-hole h3: version regex is super-linear (${ratio.toFixed(1)}x for 4x input)`,
  ).toBe("linear");
});
