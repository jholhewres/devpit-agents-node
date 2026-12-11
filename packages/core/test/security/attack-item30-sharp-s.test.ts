import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let userDir: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-item30-sharp-");
  const root = await realpath(home.home);
  folder = join(root, "repo");
  userDir = join(root, "claude-config");
  await mkdir(join(folder, "docs"), { recursive: true });
  await mkdir(userDir, { recursive: true });
  // The import names a file not written yet, so only its folded name protects it.
  await writeFile(join(folder, "docs", "CLAUDE.md"), "Read @stra\u00dfe.md first");
});
afterAll(() => home.cleanup());

test("devflow sharp-s: capital sharp s names the imported file too", () => {
  const reading = classifyRequest(
    { tool: "Write", input: { file_path: join(folder, "docs", "stra\u1e9ee.md") }, cwd: folder },
    folder,
    userDir,
  );
  if (reading.approvable)
    throw new Error("devflow-hole sharp-s: capital sharp s folds apart from the imported name");
  expect(reading.approvable).toBe(false);
});
