import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { FakeCloud } from "../../../packages/core/test/fake-cloud.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;
let dir: string;
let home: string;
let bin: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-attack-h1-"));
  home = join(dir, "node");
  bin = join(dir, "bin");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("devflow h1: a stale state.json naming an unrelated live pid does not keep run from starting", async () => {
  const cloud = new FakeCloud();
  // A node killed without a clean stop left connection online; its pid now belongs to another program.
  const unrelated = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(
      join(home, "credentials.json"),
      JSON.stringify({
        nodeId: "n1",
        accountId: "acc1",
        token: "t".repeat(43),
        cloud: cloud.url,
        pairedAt: "2026-12-11T00:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(home, "state.json"),
      JSON.stringify({
        pid: unrelated.pid,
        startedAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:01.000Z",
        connection: "online",
        nodeId: "n1",
        sessions: 0,
        turns: 0,
      }),
      { mode: 0o600 },
    );
    await fakeBin(bin, "tmux", 'echo "tmux 3.4"');
    proc = Bun.spawn([process.execPath, main, "run"], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stdout: "ignore",
      stderr: "ignore",
    });
    const outcome = await Promise.race([
      proc.exited.then(() => "exited"),
      cloud
        .waitFor("hello", () => true, 10_000)
        .then(
          () => "connected",
          () => "timeout",
        ),
    ]);
    expect(
      outcome === "connected"
        ? "ok"
        : "devflow-hole h1: a stale pid in state.json keeps run from starting",
    ).toBe("ok");
  } finally {
    proc?.kill("SIGTERM");
    await proc?.exited;
    unrelated.kill();
    cloud.stop();
  }
}, 20_000);
