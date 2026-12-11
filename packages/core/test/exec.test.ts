import { describe, expect, test } from "bun:test";
import { exec } from "@devpit/node-core";

describe("exec", () => {
  test("output past the cap is cut and the process stopped, without waiting for the timeout", async () => {
    const started = Date.now();
    const result = await exec(["yes"], { maxBytes: 4096, timeoutMs: 10_000 });
    expect(result.stdout).toBe("y\n".repeat(2048));
    expect(result.truncated).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a process past its timeout is killed and reported", async () => {
    const started = Date.now();
    const result = await exec(["sleep", "30"], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("a child that keeps the pipes open cannot hold exec past timeout and drain", async () => {
    const started = Date.now();
    const result = await exec(["sh", "-c", "echo hi; (sleep 30 &) ; sleep 30"], { timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(result.stdout).toBe("hi\n");
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test("a process that exits but leaves a child on its pipes returns soon, not at its timeout", async () => {
    const started = Date.now();
    const result = await exec(["sh", "-c", "echo hi; sleep 30 &"], { timeoutMs: 10_000 });
    expect(result.timedOut).toBe(false);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("hi\n");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("normal output and exit code come back whole", async () => {
    const result = await exec(["sh", "-c", "echo out; echo err >&2; exit 3"]);
    expect(result).toEqual({ code: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
  });
});
