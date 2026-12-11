import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-h2-");
  folder = join(await realpath(home.home), "repo");
  await mkdir(join(folder, "src"), { recursive: true });
});
afterAll(() => home.cleanup());

test("devflow h2: tree with -o inside a flag group writes a file, never an agent-approvable read", () => {
  const writes = ["tree -ao CLAUDE.md", "tree -ao .git/config", "tree -fo AGENTS.md src"];
  const approvable = writes.filter(
    (command) =>
      classifyRequest({ tool: "Bash", input: { command }, cwd: folder }, folder).approvable,
  );
  if (approvable.length)
    throw new Error("devflow-hole h2: tree -ao writes a file yet reads as an approvable read");
  expect(approvable).toEqual([]);
});
