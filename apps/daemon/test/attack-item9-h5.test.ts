import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-attack-h5-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("devflow h5: service install keeps the node home it was run with, resolved", async () => {
  const bin = join(dir, "bin");
  await fakeBin(bin, "systemctl", "exit 0");
  await fakeBin(bin, "loginctl", "exit 0");
  const config = join(dir, "config");
  // Run from dir with a relative home: this shell's node home is dir/node.
  const proc = Bun.spawnSync([process.execPath, main, "service", "install"], {
    cwd: dir,
    env: {
      HOME: join(dir, "user-home"),
      DEVPIT_NODE_HOME: "node",
      PATH: `${bin}:/usr/bin:/bin`,
      XDG_CONFIG_HOME: config,
      DEVPIT_NODE_PLATFORM: "linux",
    },
  });
  let verdict = "ok";
  // Refusing a relative home is a fix too; only a written unit is checked.
  if (proc.exitCode === 0) {
    const unit = await readFile(join(config, "systemd", "user", "devpit-node.service"), "utf8");
    const prefix = 'Environment="DEVPIT_NODE_HOME=';
    const line = unit.split("\n").find((l) => l.startsWith(prefix));
    const frozen = line?.slice(prefix.length, -1);
    const want = [join(dir, "node"), join(await realpath(dir), "node")];
    if (!frozen || !want.includes(frozen)) {
      verdict = "devflow-hole h5: a relative DEVPIT_NODE_HOME is frozen into the unit as written";
    }
  }
  expect(verdict).toBe("ok");
});
