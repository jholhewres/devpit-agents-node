import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let userDir: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-item30-quote-");
  const root = await realpath(home.home);
  folder = join(root, "repo");
  userDir = join(root, "claude-config");
  await mkdir(join(folder, "src"), { recursive: true });
  await mkdir(userDir, { recursive: true });
  await writeFile(join(folder, "x.sh"), "#!/bin/sh\n");
  await writeFile(join(folder, "CLAUDE.md"), "");
});
afterAll(() => home.cleanup());

test("devflow quote-split: a quote glued to a flag is one shell word, never a hidden flag", () => {
  for (const command of [
    "rg '--'pre=sh TODO x.sh",
    "find . '-'exec sh x.sh ';'",
    "find . '-'delete",
    "tree '-'o CLAUDE.md",
  ]) {
    const reading = classifyRequest(
      { tool: "Bash", input: { command }, cwd: folder },
      folder,
      userDir,
    );
    if (reading.approvable)
      throw new Error(
        `devflow-hole quote-split: a glued quote hides a flag that runs or writes ${JSON.stringify(command)}`,
      );
    expect(reading.approvable).toBe(false);
  }
});
