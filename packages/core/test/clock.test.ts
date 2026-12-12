import { describe, expect, test } from "bun:test";
import { atMost, Clock } from "@devpit/node-core";
import { FakeTime } from "./fake-time.ts";

describe("the node's clock", () => {
  test("many dates wait on one timer, each runs once, in order", () => {
    const time = new FakeTime();
    const clock = new Clock(time);
    const ran: string[] = [];
    clock.after(3000, () => ran.push("c"));
    clock.after(1000, () => ran.push("a"));
    clock.after(2000, () => ran.push("b"));
    expect(time.waiting).toBe(1);
    time.advance(999);
    expect(ran).toEqual([]);
    time.advance(1);
    expect(ran).toEqual(["a"]);
    time.advance(60_000);
    expect(ran).toEqual(["a", "b", "c"]);
    expect([clock.size, time.waiting]).toEqual([0, 0]);
  });

  test("repeated ones share a waking, and a late one is not made up for", () => {
    const time = new FakeTime();
    const clock = new Clock(time);
    let wakings = 0;
    const counted = new Clock({
      now: () => time.now(),
      wait: (ms, run) =>
        time.wait(ms, () => {
          wakings++;
          run();
        }),
    });
    let [a, b] = [0, 0];
    counted.every(5000, () => a++);
    time.advance(100);
    counted.every(5000, () => b++);
    time.advance(60_000);
    expect(a).toBeGreaterThanOrEqual(11);
    expect(b).toBeGreaterThanOrEqual(11);
    // Not one waking each.
    expect(wakings).toBeLessThanOrEqual(14);
    expect(clock.size).toBe(0);
  });

  test("a cancelled date never runs, even when the one before it cancels it", () => {
    const time = new FakeTime();
    const clock = new Clock(time);
    const ran: string[] = [];
    const second = clock.after(1000, () => ran.push("second"));
    clock.after(999, () => {
      ran.push("first");
      second.cancel();
    });
    const alone = clock.every(10, () => ran.push("never"));
    alone.cancel();
    time.advance(5000);
    expect(ran).toEqual(["first"]);
  });

  test("one that throws is told and stops no other, nor its own next time", () => {
    const time = new FakeTime();
    const said: string[] = [];
    const clock = new Clock(time, (error) => said.push(error.message));
    let after = 0;
    clock.every(1000, () => {
      throw new Error("boom");
    });
    clock.every(1000, () => after++);
    time.advance(3000);
    expect(said.length).toBe(3);
    expect(after).toBe(3);
  });

  test("a date set while another runs is kept", () => {
    const time = new FakeTime();
    const clock = new Clock(time);
    const ran: number[] = [];
    const step = () => {
      ran.push(time.now());
      if (ran.length < 3) clock.after(1000, step);
    };
    clock.after(1000, step);
    time.advance(10_000);
    expect(ran).toEqual([1_001_000, 1_002_000, 1_003_000]);
    clock.stop();
    expect(time.waiting).toBe(0);
  });

  test("the system's own time is used by default", async () => {
    const clock = new Clock();
    await new Promise<void>((resolve) => clock.after(20, resolve));
    expect(clock.size).toBe(0);
  });
});

test("a wait with a limit gives what came, or nothing, and holds up no exit", async () => {
  expect(await atMost(10, new Promise(() => {}))).toBeUndefined();
  expect(await atMost(1000, Promise.resolve("done"))).toBe("done");
  expect(atMost(1000, Promise.reject(new Error("no")))).rejects.toThrow("no");
  // A timer left behind would keep the process for its minute.
  const script = `import { atMost } from "@devpit/node-core"; await atMost(60_000, Promise.resolve());`;
  const at = Date.now();
  const proc = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir });
  expect(await proc.exited).toBe(0);
  expect(Date.now() - at).toBeLessThan(4000);
});
