import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { guard } from "../src/sessions/guard.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let folder: string;

const env = () => ({ PATH: process.env.PATH ?? "", HOME: root, GIT_CONFIG_NOSYSTEM: "1" });
function git(cwd: string, ...args: string[]): string {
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
  return ran.stdout.toString();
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

  // Only on a disk that tells no `A` from `a`, as a Mac's or /mnt/c: TMPDIR may name one.
  test("abuse case: objects borrowed under a folder listed as `Objects` are asked about", async () => {
    const other = join(root, "other");
    await repository(other);
    await put(join(other, "a.txt"), "theirs\n");
    git(other, "commit", "-qam", "theirs");
    const commit = git(other, "rev-parse", "HEAD").trim();
    // By another name between: such a disk may take the two for one and leave it as it was.
    await rename(join(folder, ".git/objects"), join(folder, ".git/moved"));
    await rename(join(folder, ".git/moved"), join(folder, ".git/Objects"));
    if (!existsSync(join(folder, ".git/objects"))) return;
    expect(await readdir(join(folder, ".git"))).toContain("Objects");
    expect(asks()).toEqual([undefined, undefined, undefined, undefined]);
    await put(join(folder, ".git/Objects/info/alternates"), `${join(other, ".git/objects")}\n`);
    // Git does show what is in the other one.
    expect(git(folder, "show", commit)).toContain("theirs");
    expect(asks([...READS, `git show ${commit}`])).toEqual(["ask", "ask", "ask", "ask", "ask"]);
  });

  // A Mac's disk takes no such name.
  test.if(process.platform === "linux")(
    "abuse case: a submodule whose name is no UTF-8 is not passed over",
    async () => {
      const at = Buffer.concat([Buffer.from(`${folder}/sub`), Buffer.from([0xff])]);
      await mkdir(at);
      await mkdir(Buffer.concat([at, Buffer.from("/.git")]));
      expect(asks(["git status"])).toEqual([undefined]);
      const entry = Buffer.concat([
        Buffer.from(`160000 ${"1".repeat(40)} 0\tsub`),
        Buffer.from([0xff, 0]),
      ]);
      const ran = Bun.spawnSync(["git", "update-index", "-z", "--index-info"], {
        cwd: folder,
        env: env(),
        stdin: entry,
      });
      expect(ran.success).toBe(true);
      expect(asks(["git status"])).toEqual(["ask"]);
    },
  );

  test("abuse case: a `.git` that leads out through a link and a `..` is not the one beside it", async () => {
    const other = join(root, "other");
    await repository(other);
    git(other, "worktree", "add", "-q", join(root, "tree"));
    const asked = (at: string) =>
      guard({
        level: "read-only",
        folder: at,
        tool: "Bash",
        toolInput: { command: "git log -p" },
        cwd: at,
      })?.decision;
    /** What git opens is `other`; what a path tidied first names is made here. */
    const decoy = async (at: string) => {
      await put(join(at, "HEAD"), "ref: refs/heads/main\n");
      for (const name of ["objects", "refs"]) await mkdir(join(at, name), { recursive: true });
    };
    const sub = join(root, "as-sub");
    await decoy(join(sub, "d"));
    await put(join(sub, "d/config"), `[core]\n\tworktree = ${sub}\n`);
    await symlink(join(other, ".git/objects"), join(sub, "d/link"));
    await put(join(sub, ".git"), "gitdir: d/link/..\n");
    expect(asked(sub)).toBe("ask");

    const tree = join(root, "as-tree");
    await put(join(tree, "worktrees/tree/gitdir"), `${join(tree, ".git")}\n`);
    await put(join(tree, "worktrees/tree/commondir"), "../..\n");
    await symlink(join(other, ".git/objects"), join(tree, "link"));
    await put(join(tree, ".git"), "gitdir: link/../worktrees/tree\n");
    expect(asked(tree)).toBe("ask");
  });

  test("abuse case: a repository's own files that lead out of it are asked about", async () => {
    const outside = join(root, "outside.txt");
    await put(outside, "WORD1! WORD2!\n");
    git(folder, "config", "core.attributesFile", outside);
    expect(asks()).toEqual(["ask", "ask", "ask", "ask"]);
    git(folder, "config", "--unset", "core.attributesFile");
    for (const name of [
      "info/grafts",
      "info/attributes",
      "objects/info/alternates",
      "objects/aa",
      "refs/heads/x",
      "rebase-merge/done",
    ]) {
      const path = join(folder, ".git", name);
      await mkdir(dirname(path), { recursive: true });
      await symlink(outside, path);
      expect({ name, asked: asks(["git status"]) }).toEqual({ name, asked: ["ask"] });
      await rm(path);
    }
    // Objects of another repository, with no link.
    await put(
      join(folder, ".git/objects/info/alternates"),
      `${join(root, "other/.git/objects")}\n`,
    );
    expect(asks(["git log -p"])).toEqual(["ask"]);
    await writeFile(join(folder, ".git/objects/info/alternates"), "");
    expect(asks(["git log -p"])).toEqual([undefined]);
    // A hook that is a link runs in no read.
    await symlink(outside, join(folder, ".git/hooks/pre-commit"));
    expect(asks()).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("abuse case: an object or a pack that is a link to another repository's is asked about", async () => {
    const other = join(root, "other");
    await repository(other);
    const blob = git(other, "rev-parse", "HEAD:a.txt").trim();
    const loose = join("objects", blob.slice(0, 2), blob.slice(2));
    const path = join(folder, ".git", loose);
    await rm(path, { force: true });
    await mkdir(dirname(path), { recursive: true });
    await symlink(join(other, ".git", loose), path);
    expect(asks([`git show ${blob}`])).toEqual(["ask"]);
    await rm(path);
    expect(asks(["git status"])).toEqual([undefined]);
    await symlink(join(other, ".git/x.pack"), join(folder, ".git/objects/pack/pack-x.pack"));
    expect(asks([`git show ${blob}`])).toEqual(["ask"]);
  });

  test("abuse case: a diff of what lies beside the repository is no read of it", async () => {
    const session = join(root, "session");
    await repository(join(session, "in"));
    await put(join(session, "x/.env"), "KEY=1\n");
    await mkdir(join(session, "y"));
    const asked = (command: string, cwd = session) =>
      guard({ level: "ask", folder: session, tool: "Bash", toolInput: { command }, cwd })?.decision;
    expect(asked("git diff ../x ../y", join(session, "in"))).toBe("ask");
    expect(asked("git -C in diff ../x ../y")).toBe("ask");
    await mkdir(join(session, "in/deep"));
    expect(asked("git -C in/deep diff ../a.txt")).toBe("allow");
  });

  test("`git -C` of a folder in the agent's scope is judged as a git that runs there", async () => {
    const session = join(root, "session");
    await repository(session);
    const asked = (
      command: string,
      folders: string[] = [folder],
      level: "ask" | "read-only" = "ask",
    ) =>
      guard({
        level,
        folder: session,
        folders,
        tool: "Bash",
        toolInput: { command },
        cwd: session,
      })?.decision;
    // The CLI itself asks about each `-C`: the node has to say yes.
    for (const at of [session, ".", folder])
      for (const read of ["status --short", "log --oneline -1", "diff a.txt", "show"])
        expect({ at, read, asked: asked(`git -C ${at} ${read}`) }).toEqual({
          at,
          read,
          asked: "allow",
        });
    expect(asked(`git -C ${session} status`, [], "read-only")).toBe("allow");
    expect(asked(`git -C ${folder} status`, [folder], "read-only")).toBe("ask");

    const link = join(session, "link");
    await symlink(join(folder, ".git/objects"), link);
    await mkdir(join(session, ".ssh"));
    await repository(join(session, ".ssh/keys"));
    for (const command of [
      `git -C ${root} status`,
      `git -C ${join(root, "none")} status`,
      `git -C ${session} -C ${folder} status`,
      `git -C ${session} -c core.fsmonitor=./run status`,
      `git -c core.fsmonitor=./run -C ${session} status`,
      `git -C ${session} --git-dir=${folder}/.git status`,
      `git --work-tree=${folder} -C ${session} status`,
      `git -C${session} status`,
      `git -C ${session} push`,
      `git -C ${session} diff ${root}/x`,
      `git -C ${folder} diff ../outside`,
      "git -C '' status",
      "git -C",
      `git -C ${session}`,
      `git -C ${link}/.. status`,
      "git -C ../repo/../.. status",
      `git -C ${folder} show HEAD:.env`,
    ])
      expect({ command, asked: asked(command) }).toEqual({ command, asked: "ask" });
    // A path is of the folder git runs in, not of the one the command does.
    await put(join(folder, "deep/.env"), "x");
    expect(asked(`git -C ${folder}/deep diff .env`)).toBe("ask");

    git(folder, "config", "core.fsmonitor", "./run");
    expect(asked(`git -C ${folder} status`)).toBe("ask");
    expect(asked(`git -C ${session} status`)).toBe("allow");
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
