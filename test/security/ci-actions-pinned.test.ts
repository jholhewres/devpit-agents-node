import { expect, test } from "bun:test";

const ci = await Bun.file(new URL("../../.github/workflows/ci.yml", import.meta.url)).text();

test("every action in the CI workflow is pinned to a full commit SHA", () => {
  const refs = [...ci.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)]
    .map((m) => m[1] ?? "")
    .filter((ref) => !ref.startsWith("./"));
  expect(refs.length).toBeGreaterThan(0);
  const movable = refs
    .filter((ref) => !/@[0-9a-f]{40}$/.test(ref))
    .map((ref) => `devflow-hole h1: action not pinned to a commit SHA: ${ref}`);
  expect(movable).toEqual([]);
});
