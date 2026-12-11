import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-h3-");
  folder = join(await realpath(home.home), "repo");
  await mkdir(join(folder, "docs"), { recursive: true });
  await writeFile(join(folder, "CLAUDE.md"), "See @docs/agent-rules.md");
  await writeFile(join(folder, "docs", "agent-rules.md"), "");
});
afterAll(() => home.cleanup());

test("devflow h3: a file CLAUDE.md imports steers agents, never an agent-approvable edit", () => {
  const reading = classifyRequest(
    { tool: "Write", input: { file_path: join(folder, "docs", "agent-rules.md") }, cwd: folder },
    folder,
  );
  if (reading.approvable)
    throw new Error("devflow-hole h3: a file CLAUDE.md imports is an agent-approvable edit");
  expect(reading.approvable).toBe(false);
});
