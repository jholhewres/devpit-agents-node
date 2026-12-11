import { afterAll, beforeAll, expect, test } from "bun:test";
import { link, mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifyRequest } from "../../src/sessions/action.ts";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let userDir: string;
beforeAll(async () => {
  home = await tempHome("dpn-exploit-item30-dot-alias-");
  const root = await realpath(home.home);
  folder = join(root, "repo");
  userDir = join(root, "claude-config");
  await mkdir(userDir, { recursive: true });
  // The folder's Claude settings are a link to a plainly named file in the folder.
  await mkdir(join(folder, ".claude"), { recursive: true });
  await mkdir(join(folder, "config"), { recursive: true });
  await writeFile(join(folder, "config", "claude-settings.json"), "{}");
  await symlink(
    join(folder, "config", "claude-settings.json"),
    join(folder, ".claude", "settings.json"),
  );
  // A package's .claude is a link to a shared folder in the repository.
  await mkdir(join(folder, "tools", "claude"), { recursive: true });
  await writeFile(join(folder, "tools", "claude", "settings.json"), "{}");
  await mkdir(join(folder, "web"), { recursive: true });
  await symlink(join(folder, "tools", "claude"), join(folder, "web", ".claude"));
  // A hard link to the repository's git config.
  await mkdir(join(folder, ".git"), { recursive: true });
  await writeFile(join(folder, ".git", "config"), "");
  await link(join(folder, ".git", "config"), join(folder, "gitconf.txt"));
});
afterAll(() => home.cleanup());

test("devflow dot-alias: a tool's config under a plain name is never an agent-approvable edit", () => {
  for (const file of ["config/claude-settings.json", "tools/claude/settings.json", "gitconf.txt"]) {
    const reading = classifyRequest(
      { tool: "Write", input: { file_path: join(folder, file) }, cwd: folder },
      folder,
      userDir,
    );
    if (reading.approvable)
      throw new Error(
        `devflow-hole dot-alias: a tool's config under a plain name is an agent-approvable edit ${file}`,
      );
    expect(reading.approvable).toBe(false);
  }
});
