import { expect, test } from "bun:test";
import type { TurnDone } from "@devpit/protocol";
import { KeptEnds } from "../src/kept-ends.ts";

const end = (turnId: string, result = "ok"): TurnDone => ({
  v: 1,
  type: "turn.done",
  turnId,
  status: "ok",
  result,
  durationMs: 1,
});

test("an end is kept for its time", () => {
  let now = 0;
  const kept = new KeptEnds(100, () => now);
  kept.add(end("a"));
  now = 60;
  kept.add(end("b"));
  expect(kept.unsure(0)).toEqual(["a", "b"]);
  now = 100;
  expect(kept.unsure(0)).toEqual(["b"]);
  expect(kept.repeat("a")).toBeUndefined();
});

test("the oldest go when there are too many, or they weigh too much", () => {
  const kept = new KeptEnds(1000, () => 0);
  for (let i = 0; i < 101; i++) kept.add(end(`t${i}`));
  expect(kept.unsure(0)).toHaveLength(100);
  expect(kept.repeat("t0")).toBeUndefined();
  for (let i = 0; i < 9; i++) kept.add(end(`big${i}`, "x".repeat(1024 * 1024)));
  expect(kept.unsure(0).at(-1)).toBe("big8");
  expect(kept.unsure(0).length).toBeLessThan(9);
});

test("only what was said since is said again, and counts as said then", () => {
  let now = 10;
  const kept = new KeptEnds(1000, () => now);
  kept.add(end("heard"));
  now = 50;
  kept.add(end("unsure"));
  now = 90;
  expect(kept.again(40).map((d) => d.turnId)).toEqual(["unsure"]);
  // Dropped again at once: it may still not have arrived.
  expect(kept.unsure(80)).toEqual(["unsure"]);
  expect(kept.repeat("heard")).toBeDefined();
});
