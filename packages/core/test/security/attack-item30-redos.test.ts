import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let userDir: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-item30-redos-");
  const root = await realpath(home.home);
  folder = join(root, "repo");
  userDir = join(root, "claude-config");
  await mkdir(join(folder, "src"), { recursive: true });
  await mkdir(userDir, { recursive: true });
});
afterAll(() => home.cleanup());

/** Median time to read an edit prompt while the folder's AGENTS.md holds one import token of `n` closing parentheses. */
async function timeWith(n: number): Promise<number> {
  await writeFile(join(folder, "AGENTS.md"), `@${")".repeat(n)}a`);
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    classifyRequest(
      { tool: "Write", input: { file_path: join(folder, "src", "a.ts") }, cwd: folder },
      folder,
      userDir,
    );
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[1] ?? 0;
}

test("devflow redos: an import token's trailing punctuation is stripped in linear time", async () => {
  await timeWith(1000);
  const small = await timeWith(8000);
  const large = await timeWith(32000);
  if (large > 8 * small)
    throw new Error(
      `devflow-hole redos: the import token strip grows faster than its input ${small.toFixed(1)} ms vs ${large.toFixed(1)} ms`,
    );
  expect(large).toBeLessThanOrEqual(8 * small);
}, 120_000);
