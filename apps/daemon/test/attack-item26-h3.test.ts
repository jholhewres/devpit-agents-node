import { afterEach, beforeEach, describe, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const main = new URL("../src/main.ts", import.meta.url).pathname;
let dir: string;
let home: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-perm-"));
  home = join(dir, "node");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function cli(args: string[]) {
  const proc = Bun.spawnSync([process.execPath, main, ...args], {
    env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
  });
  return { code: proc.exitCode, out: proc.stdout.toString() };
}

describe("devpit-hole h3", () => {
  test("lowering the ceiling below the default takes effect at once", () => {
    if (cli(["permissions", "ceiling", "full"]).code !== 0)
      throw new Error("setup: ceiling full refused");
    if (cli(["permissions", "default", "full"]).code !== 0)
      throw new Error("setup: default full refused");
    // Incident: the operator pulls every session back to read-only.
    cli(["permissions", "ceiling", "read-only"]);
    const shown = cli(["permissions", "show"]).out;
    if (!/ceiling\s+read-only/.test(shown))
      throw new Error(
        "devpit-hole h3: lowering the ceiling was refused; sessions keep running at full",
      );
    if (!/default\s+read-only/.test(shown))
      throw new Error("devpit-hole h3: the default was left above the ceiling");
  });
});
