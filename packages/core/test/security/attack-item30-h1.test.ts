import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-h1-");
  folder = join(await realpath(home.home), "repo");
  await mkdir(join(folder, "scripts"), { recursive: true });
  // Any executable in the folder the session can edit: gradlew, scripts, node_modules bins, git hook samples.
  await writeFile(join(folder, "scripts", "build.sh"), "#!/bin/sh");
  await chmod(join(folder, "scripts", "build.sh"), 0o755);
});
afterAll(() => home.cleanup());

test("devflow h1: rg --hostname-bin runs a program, never an agent-approvable read", () => {
  const command =
    "rg --hostname-bin=scripts/build.sh --hyperlink-format=default --color=always foo";
  const reading = classifyRequest({ tool: "Bash", input: { command }, cwd: folder }, folder);
  if (reading.approvable)
    throw new Error("devflow-hole h1: rg --hostname-bin reads as an agent-approvable read");
  expect(reading.approvable).toBe(false);
});
