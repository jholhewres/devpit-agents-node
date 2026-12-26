import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { watchChanges } from "@devpit/node-core";
import { sleep, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let stop: () => void = () => {};
beforeEach(async () => {
  home = await tempHome("dpn-watch-");
});
afterEach(() => {
  stop();
  return home.cleanup();
});

test("a change is told at once, and many close together a few times, the last included", async () => {
  const path = join(home.home, "out");
  await writeFile(path, "");
  let told = 0;
  let seen = 0;
  stop = watchChanges(
    path,
    () => {
      told++;
      seen = Bun.file(path).size;
    },
    { joinMs: 100 },
  );
  // A Mac that is busy may lose a change made just as the watch starts.
  for (let i = 0; i < 200 && !told; i++) {
    await appendFile(path, "x");
    await sleep(20);
  }
  await sleep(400);
  told = 0;
  const size = Bun.file(path).size;
  const from = performance.now();
  await appendFile(path, "x");
  await until(() => told > 0, 1000, 1);
  expect(performance.now() - from).toBeLessThan(80);
  for (let i = 0; i < 100; i++) await appendFile(path, "x");
  await until(() => seen === size + 101, 2000);
  await sleep(250);
  expect(told).toBeLessThan(12);
  const before = told;
  await sleep(150);
  expect(told).toBe(before);
  stop();
  await appendFile(path, "x");
  await sleep(150);
  expect(told).toBe(before);
});

test("in a folder only the files asked about count, and one that is not there throws nothing", async () => {
  const told: string[] = [];
  stop = watchChanges(home.home, () => told.push("changed"), {
    only: (file) => file === "choice.json",
  });
  await writeFile(join(home.home, "state.json"), "1");
  await sleep(100);
  expect(told).toEqual([]);
  await writeFile(join(home.home, "choice.json"), "1");
  await until(() => told.length > 0);
  watchChanges(join(home.home, "none"), () => told.push("never"))();
});
