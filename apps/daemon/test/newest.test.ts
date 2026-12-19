import { expect, test } from "bun:test";
import { newestOnly } from "../src/newest.ts";

function reads() {
  const open: PromiseWithResolvers<string>[] = [];
  const told: string[] = [];
  const read = newestOnly(
    () => {
      const one = Promise.withResolvers<string>();
      open.push(one);
      return one.promise;
    },
    (value) => told.push(value),
  );
  return { open, told, read };
}

test("what was read before a change never comes after it", async () => {
  const { open, told, read } = reads();
  const both = [read(), read()];
  open[1]?.resolve("new");
  await both[1];
  open[0]?.resolve("old");
  await both[0];
  expect(told).toEqual(["new"]);
});

test("a reading that fails does not cost the good one before it", async () => {
  const { open, told, read } = reads();
  const both = [read(), read()];
  open[1]?.reject(new Error("config"));
  await expect(both[1]).rejects.toThrow("config");
  open[0]?.resolve("good");
  await both[0];
  expect(told).toEqual(["good"]);
});
