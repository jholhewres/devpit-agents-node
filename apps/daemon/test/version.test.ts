import { expect, test } from "bun:test";

const main = new URL("../src/main.ts", import.meta.url).pathname;
const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();

test("devpit-node --version prints the package version", () => {
  const run = Bun.spawnSync(["bun", main, "--version"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString().trim()).toBe(pkg.version);
});

test("devpit-node with an unknown command exits non-zero with usage", () => {
  const run = Bun.spawnSync(["bun", main, "no-such-command"]);
  expect(run.exitCode).toBe(2);
  expect(run.stderr.toString()).toContain("Usage");
});
