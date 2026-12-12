import { expect, test } from "bun:test";
import { Clock, freeNow, Meter, Resources } from "@devpit/node-core";
import { nodeRuntime } from "@devpit/protocol";

const told = {
  sessionsByState: { starting: 0, busy: 1, idle: 0, waiting: 0 },
  queue: { operator: 0, agent: 2, schedule: 0, background: 0 },
  pressure: ["memory" as const],
};

test("it says what the node costs since the last look, and how late it was", async () => {
  const clock = new Clock();
  const meter = new Meter(clock, () => told);
  meter.watch(true);
  meter.watch(true);
  expect(clock.size).toBe(1);
  await Bun.sleep(600);
  // The loop is held for a while, as a long parse would.
  const until = performance.now() + 500;
  while (performance.now() < until);
  await Bun.sleep(50);
  const first = nodeRuntime.parse(meter.read());
  expect(first).toMatchObject(told);
  expect(first.memoryBytes).toBeGreaterThan(10 * 2 ** 20);
  expect(first.cpuPercent).toBeGreaterThan(20);
  expect(first.loopDelayMs.max).toBeGreaterThan(100);
  expect(first.loopDelayMs.max).toBeLessThan(1000);
  // A look right after another says the same: it measured nothing yet.
  expect(meter.read()).toMatchObject({
    cpuPercent: first.cpuPercent,
    loopDelayMs: first.loopDelayMs,
  });
  // With nothing running, no timer is kept.
  meter.watch(false);
  expect(clock.size).toBe(0);
});

test("a disk is full under its floor, and only when it can be told", async () => {
  const of = async (diskBytes?: number) => {
    const free = { availableBytes: 2 ** 34, load1: 0, ...(diskBytes ? { diskBytes } : {}) };
    const resources = new Resources({ cores: 4, totalBytes: 2 ** 34 }, async () => free);
    expect(resources.diskFull).toBe(false);
    await resources.refresh();
    return resources.diskFull;
  };
  expect(await of(100 * 2 ** 20)).toBe(true);
  expect(await of(2 ** 30)).toBe(false);
  expect(await of()).toBe(false);
  expect((await freeNow("/")).diskBytes).toBeGreaterThan(0);
  expect(await freeNow("/no/such/folder")).not.toHaveProperty("diskBytes");
});
