import { expect, test } from "bun:test";
import { filterSteps } from "../src/sessions/seal.ts";

test("the filter of each processor is whole: every jump stays in it, and it ends by returning", () => {
  for (const arch of ["x64", "arm64"] as const) {
    const steps = filterSteps(arch);
    expect(steps.length).toBeLessThan(4096);
    for (const [i, [code, jt, jf]] of steps.entries())
      if ((code & 7) === 5) expect(i + 1 + Math.max(jt, jf)).toBeLessThan(steps.length);
    expect(steps.at(-1)?.[0]).toBe(6);
  }
});

test("abuse case: a program let to the network still watches no folder", () => {
  for (const [arch, watch] of [
    ["x64", 254],
    ["arm64", 27],
  ] as const) {
    const steps = filterSteps(arch, { network: true });
    const at = steps.findIndex(([code, , , nr]) => code === 0x15 && nr === watch);
    expect(steps[at + 1]).toEqual([0x06, 0, 0, 0x00050000 | 28]);
  }
});
