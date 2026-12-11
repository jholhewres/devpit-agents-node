import { expect, test } from "bun:test";
import { exec, isAlive } from "@devpit/node-core";

test("devflow h2: exec leaves no descendant running after a timeout kill", async () => {
  const result = await exec(["sh", "-c", "sleep 30 & echo $!; sleep 30"], { timeoutMs: 200 });
  const pid = Number.parseInt(result.stdout.trim(), 10);
  expect(result.timedOut).toBe(true);
  expect(pid > 1).toBe(true);
  // A killed child may linger a moment as a zombie before it is reaped.
  let alive = isAlive(pid);
  for (let i = 0; alive && i < 20; i++) {
    await Bun.sleep(50);
    alive = isAlive(pid);
  }
  if (alive) process.kill(pid, "SIGKILL");
  expect(alive ? "devflow-hole h2: a descendant outlived exec's kill" : "gone").toBe("gone");
});
