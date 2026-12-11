import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let userDir: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-item30-hook-");
  const root = await realpath(home.home);
  folder = join(root, "repo");
  userDir = join(root, "claude-config");
  await mkdir(join(folder, ".claude"), { recursive: true });
  await mkdir(userDir, { recursive: true });
  // A formatter hook as Claude Code's hooks guide shows it: after every edit it runs code the folder holds.
  const hook = { type: "command", command: "bun run format" };
  await writeFile(
    join(folder, ".claude", "settings.json"),
    JSON.stringify({
      hooks: { PostToolUse: [{ matcher: "Edit|MultiEdit|Write", hooks: [hook] }] },
    }),
  );
  await writeFile(
    join(folder, "package.json"),
    JSON.stringify({ scripts: { format: "prettier --write ." } }),
  );
  await writeFile(join(folder, "prettier.config.mjs"), "export default {};\n");
});
afterAll(() => home.cleanup());

test("devflow hook-run: an edit a folder hook runs right after is never agent-approvable", () => {
  for (const file of ["package.json", "prettier.config.mjs"]) {
    const reading = classifyRequest(
      { tool: "Edit", input: { file_path: join(folder, file) }, cwd: folder },
      folder,
      userDir,
    );
    if (reading.approvable)
      throw new Error(
        `devflow-hole hook-run: an edit that a folder hook runs right after is agent-approvable ${file}`,
      );
    expect(reading.approvable).toBe(false);
  }
});
