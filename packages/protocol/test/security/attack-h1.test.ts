import { expect, test } from "bun:test";
import { decodeNodeToCloud } from "@devpit/protocol";
import { z } from "zod";

// Counts the Zod issues one hello builds: the decoder reads result.error, which
// finalizes every issue through the global error map before issuesOf keeps 20.
function issuesBuilt(items: number): number {
  let count = 0;
  const previous = z.config().customError;
  z.config({
    customError: () => {
      count++;
      return undefined;
    },
  });
  try {
    const decoded = decodeNodeToCloud(
      JSON.stringify({
        v: 1,
        type: "hello",
        id: "m1",
        protocol: "1.0",
        node: { version: "0.1.0", os: "linux", arch: "x64" },
        capabilities: new Array(items).fill(1),
      }),
    );
    expect(decoded.ok).toBe(false);
  } finally {
    z.config({ customError: previous });
  }
  return count;
}

test("h1: a capabilities array past its max is refused without validating every element", () => {
  const small = issuesBuilt(1_000);
  const large = issuesBuilt(100_000);
  expect(
    large <= 2 * Math.max(small, 1),
    "devflow-hole h1: issues grow with array length past its max",
  ).toBe(true);
});
