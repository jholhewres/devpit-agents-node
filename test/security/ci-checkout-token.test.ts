import { expect, test } from "bun:test";

const ci = await Bun.file(new URL("../../.github/workflows/ci.yml", import.meta.url)).text();

// Splits the workflow into step blocks: each starts at a "- uses:", "- run:" or "- name:" line.
function steps(yaml: string): string[] {
  return yaml.split(/^\s*-\s+(?=uses:|run:|name:)/m).slice(1);
}

test("no checkout step leaves the job token in .git/config", () => {
  const checkouts = steps(ci).filter((step) => /^uses:\s*actions\/checkout@/.test(step));
  expect(checkouts.length).toBeGreaterThan(0);
  const leaking = checkouts
    .filter((step) => !/persist-credentials:\s*false/.test(step))
    .map((step) => `devflow-hole h3: checkout persists the job token: ${step.split("\n")[0]}`);
  expect(leaking).toEqual([]);
});
