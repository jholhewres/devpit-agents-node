import { describe, expect, test } from "bun:test";

const ci = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();

describe("CI workflow", () => {
  test("installs with a frozen lockfile", () => {
    expect(ci).toContain("bun install --frozen-lockfile");
  });

  test("runs the checks and the tests", () => {
    expect(ci).toContain("bun run check");
    expect(ci).toContain("bun test");
  });

  test("compiles the binary for every supported target", () => {
    for (const target of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"]) {
      expect(ci).toContain(target);
    }
  });
});
