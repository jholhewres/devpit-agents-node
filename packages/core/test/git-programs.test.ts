import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { guard } from "../src/sessions/guard.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let folder: string;

const env = () => ({ PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1" });
function git(cwd: string, ...args: string[]): void {
  const ran = Bun.spawnSync(
    [
      "git",
      "-c",
      "protocol.file.allow=always",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      ...args,
    ],
    { cwd, env: env() },
  );
  if (!ran.success) throw new Error(`git ${args[0]}: ${ran.stderr.toString()}`);
}
async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}
async function repository(at: string): Promise<void> {
  await mkdir(at, { recursive: true });
  git(at, "init", "-q");
  await put(join(at, "a.txt"), "one\n");
  git(at, "add", "a.txt");
  git(at, "commit", "-qm", "one");
  await put(join(at, "a.txt"), "two\n");
}
const decided = (command: string) =>
  guard({ level: "read-only", folder, tool: "Bash", toolInput: { command }, cwd: folder });
const READS = ["git status", "git diff", "git log -p", "git show"];
const asks = (rows = READS) => rows.map((command) => decided(command)?.decision);

beforeEach(async () => {
  home = await tempHome("dpn-git-");
  root = await realpath(home.home);
  folder = join(root, "repo");
  await repository(folder);
});
afterEach(() => home.cleanup());

describe("a git that reads, in a repository that may name a program", () => {
  test("an ordinary one is not asked about: remotes, an include, Git LFS, its own hooks' folder", async () => {
    expect(asks()).toEqual([undefined, undefined, undefined, undefined]);
    for (const [key, value] of [
      ["remote.origin.url", "git@example.com:a/b.git"],
      ["branch.main.remote", "origin"],
      ["branch.main.vscode-merge-base", "origin/main"],
      ["core.hooksPath", ".husky/_"],
      ["core.fsmonitor", "true"],
      ["core.sshCommand", "ssh -i key"],
      ["pager.log", "false"],
      ["diff.lockb.xfuncname", "x"],
      ["include.path", "../.gitconfig-shared"],
    ] as const)
      git(folder, "config", key, value);
    git(folder, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    git(folder, "config", "filter.lfs.smudge", "git-lfs smudge -- %f");
    git(folder, "config", "filter.lfs.process", "git-lfs filter-process");
    git(folder, "config", "filter.lfs.required", "true");
    await put(join(folder, ".gitconfig-shared"), "[push]\n\tautoSetupRemote = true\n");
    expect(asks()).toEqual([undefined, undefined, undefined, undefined]);
  });

  test.each([
    ["core.fsmonitor", "./run"],
    ["core.pager", "./run"],
    ["core.worktree", "/"],
    ["pager.diff", "./run"],
    ["diff.external", "./run"],
    ["diff.x.command", "./run"],
    ["diff.x.textconv", "./run"],
    ["diff.submodule", "diff"],
    ["filter.x.clean", "./run"],
    ["filter.x.process", "./run"],
    ["filter.lfs.clean", "./run clean -- %f"],
    ["lfs.extension.x.clean", "./run"],
    ["gpg.program", "./run"],
    ["gpg.ssh.program", "./run"],
    ["log.showSignature", "true"],
    ["merge.x.driver", "./run"],
    ["log.diffMerges", "remerge"],
    ["hook.x.command", "./run"],
    ["remote.origin.promisor", "true"],
    ["extensions.partialClone", "origin"],
    ["some.newerSetting", "x"],
  ])("abuse case: with %s = %s every read is asked about", (key, value) => {
    git(folder, "config", key, value);
    expect(asks()).toEqual(["ask", "ask", "ask", "ask"]);
  });

  test("abuse case: one named by an included file, or for a worktree alone, counts too", async () => {
    await put(join(folder, ".gitconfig-shared"), "[diff]\n\texternal = ./run\n");
    git(folder, "config", "include.path", "../.gitconfig-shared");
    expect(asks(["git diff"])).toEqual(["ask"]);
    git(folder, "config", "--unset", "include.path");
    expect(asks(["git diff"])).toEqual([undefined]);
    git(folder, "config", "extensions.worktreeConfig", "true");
    git(folder, "config", "--worktree", "core.fsmonitor", "./run");
    expect(asks(["git diff"])).toEqual(["ask"]);
  });

  test("abuse case: the hook of the index a git status refreshes runs, so it is asked about", async () => {
    const ran = join(root, "ran");
    for (const at of [".git/hooks", ".husky"]) {
      const hook = join(folder, at, "post-index-change");
      await put(hook, `#!/bin/sh\n: > "${ran}"\n`);
      await chmod(hook, 0o755);
      if (at === ".husky") git(folder, "config", "core.hooksPath", ".husky");
      expect(asks(["git status"])).toEqual(["ask"]);
      await rm(hook);
      expect(asks(["git status"])).toEqual([undefined]);
    }
  });

  test("a submodule opened by itself, or a worktree of one, is not asked about while it is its own", async () => {
    const other = join(root, "other");
    await repository(other);
    git(folder, "submodule", "add", "-q", other, "sub");
    const sub = join(folder, "sub");
    const tree = join(root, "tree");
    git(sub, "worktree", "add", "-q", tree);
    const asked = (at: string) =>
      READS.map(
        (command) =>
          guard({ level: "read-only", folder: at, tool: "Bash", toolInput: { command }, cwd: at })
            ?.decision,
      );
    const none = READS.map(() => undefined);
    const all = READS.map(() => "ask" as const);
    expect(asked(sub)).toEqual(none);
    expect(asked(tree)).toEqual(none);

    const config = (value: string) =>
      git(root, "config", "-f", join(folder, ".git/modules/sub/config"), "core.worktree", value);
    // Somewhere else, by its path or by a link in the submodule that leads there.
    config(other);
    expect(asked(sub)).toEqual(all);
    await symlink(other, join(sub, "out"));
    config(join(sub, "out"));
    expect(asked(sub)).toEqual(all);
    // Another submodule's `.git`, put in a folder it does not name.
    config("../../../sub");
    expect(asked(sub)).toEqual(none);
    const planted = join(root, "planted");
    await put(join(planted, ".git"), `gitdir: ${join(folder, ".git/modules/sub")}\n`);
    expect(asked(planted)).toEqual(all);
    git(sub, "config", "diff.external", "./run");
    expect(asked(sub)).toEqual(all);
    expect(asked(tree)).toEqual(all);
  });

  test("abuse case: a submodule's own config counts, and an ordinary one asks nothing", async () => {
    const other = join(root, "other");
    await repository(other);
    git(folder, "submodule", "add", "-q", other, "sub");
    expect(asks()).toEqual([undefined, undefined, undefined, undefined]);
    git(join(folder, "sub"), "config", "core.fsmonitor", "./run");
    expect(asks()).toEqual(["ask", "ask", "ask", "ask"]);
    git(join(folder, "sub"), "config", "--unset", "core.fsmonitor");
    git(join(folder, "sub"), "config", "core.worktree", root);
    expect(asks(["git status"])).toEqual(["ask"]);
  });

  test("the reason says why, without the repository's words", () => {
    git(folder, "config", "diff.external", "./secret-program");
    const { reason, rule } = decided("git diff") ?? {};
    expect(rule).toBe("command");
    expect(reason).toContain("program");
    expect(reason).not.toContain("secret-program");
  });

  test("abuse case: a config git cannot read is asked about", async () => {
    await writeFile(join(folder, ".git", "config"), "[broken");
    expect(asks(["git status"])).toEqual(["ask"]);
  });
});
