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
  // An absolute bound, not a ratio of sub-millisecond timings: 100 k digits
  // took about 1.8 s with the quadratic scan and take well under this now.
  const ms = await cost(100_000);
  expect(
    ms < 250 ? "linear" : `devflow-hole h3: version regex is super-linear (${ms.toFixed(0)} ms)`,
  ).toBe("linear");
});
