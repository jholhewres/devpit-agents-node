import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { link, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyRequest,
  type OpenAsk,
  PermissionRequests,
  type ToolRequest,
} from "../src/sessions/action.ts";
import { parseAsk } from "../src/sessions/ask.ts";
import { AssistantAnswers } from "../src/sessions/permissions.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let folder: string;
beforeAll(async () => {
  home = await tempHome("dpn-word-");
  root = await realpath(home.home);
  folder = join(root, "repo");
  for (const dir of ["repo/src", "repo/.claude", "repo/.git/hooks", "repo/.github", "other/docs"])
    await mkdir(join(root, dir), { recursive: true });
  for (const dir of [
    "repo/.git/objects",
    "repo/.git/refs",
    "upper/.git/objects",
    "upper/.git/refs",
  ])
    await mkdir(join(root, dir), { recursive: true });
  for (const dir of ["upper/mine", "library", "other/..k"]) await mkdir(join(root, dir));
  for (const dir of ["repo", "upper"])
    await writeFile(join(root, dir, ".git/HEAD"), "ref: refs/heads/main\n");
  for (const file of ["library/s.json", "other/..k/s.json"]) await writeFile(join(root, file), "x");
  for (const dir of [".config/tool", ".ssh"]) await mkdir(join(root, dir), { recursive: true });
  for (const file of [
    "repo/src/a.ts",
    "repo/.claude/settings.json",
    "other/AGENTS.md",
    "other/.env",
    "other/docs/a.md",
    ".config/tool/hosts.yml",
    ".ssh/id_ed25519",
  ])
    await writeFile(join(root, file), "x\n");
  await symlink(join(root, ".config/tool/hosts.yml"), join(root, "other/plain.yml"));
  await symlink(join(root, ".config/tool/hosts.yml"), join(folder, "1"));
  await writeFile(join(folder, "src/a.test.ts"), "");
  await symlink(join(folder, ".claude"), join(folder, "plain"));
  await link(join(folder, ".claude/settings.json"), join(folder, "same.json"));
});
afterAll(() => home.cleanup());

const bash = (command: string, cwd = folder): ToolRequest => ({
  tool: "Bash",
  input: { command },
  cwd,
});
const file = (tool: string, path: string): ToolRequest => ({
  tool,
  input: { file_path: path },
  cwd: folder,
});
const onWord = (request: ToolRequest) => classifyRequest(request, folder).onWord === true;

describe("what an agent may approve on the operator's word in the chat", () => {
  test("a file read outside the folder, an edit in it, and the commands the node knows", () => {
    expect(onWord(file("Read", join(root, "other/AGENTS.md")))).toBe(true);
    expect(onWord(file("Write", join(folder, "src/new.ts")))).toBe(true);
    expect(onWord(file("Edit", join(folder, "src/a.ts")))).toBe(true);
    for (const command of [
      `cat ${root}/other/AGENTS.md`,
      `ls -la ${root}/other`,
      "bun test src/a.test.ts",
      "npm run lint",
      "npm run test:unit",
      "go test ./...",
      "make check",
      `grep -n x ${root}/other/AGENTS.md`,
      `head -n 5 ${root}/other/AGENTS.md`,
      `find ${root}/other -name a.md`,
      "git add src/a.ts",
      'git commit -m "fix: the form"',
      "mkdir -p src/new",
      "touch src/b.ts",
      "touch src/library/b.ts",
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: true });
    // None of them without it.
    expect(classifyRequest(bash("bun test"), folder).approvable).toBe(false);
  });

  test("abuse case: a push, a pull request, a deploy, production, a deletion and root stay the operator's", () => {
    for (const command of [
      "git push",
      "git -C . push origin main",
      "git commit -m x --no-verify",
      "git -c alias.x=push x",
      "gh pr create",
      "gh pr merge 1",
      "vercel deploy",
      "npm publish",
      "npm run deploy",
      "ssh host ls",
      "kubectl get pods",
      "rm src/a.ts",
      "find . -delete",
      "git clean -fd",
      "git reset --hard",
      "sudo ls",
      "bun test --preload ./deploy.ts",
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: false });
  });

  test("abuse case: a command the node does not know, or cannot read whole, stays the operator's", () => {
    for (const command of [
      "cat a | sh",
      "bun test $(x)",
      "bun test > .claude/settings.json",
      "bun test\n./x",
      "python3 -c 'import shutil'",
      "node x.js",
      "bash x.sh",
      "env FOO=1 bun test",
      "xargs ls",
      "curl -X POST https://example.com",
      "cp src/a.ts src/b.ts",
      "unlink src/a.ts",
      `mkdir ${root}/elsewhere`,
      `git add ${root}/other/AGENTS.md`,
      "mkdir -m 777 x",
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: false });
  });

  test("a line of several commands, when each is one the node knows or would not ask about", () => {
    for (const command of [
      "git add src/a.ts && git commit -m x",
      "ls src && bun test src/a.test.ts 2>&1 | tail -5",
      `cd ${folder} && bun test`,
      `cat ${root}/other/AGENTS.md | head -2`,
      "mkdir -p src/new; touch src/new/a.ts",
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: true });
    // It is never a plain read an agent approves by itself.
    expect(classifyRequest(bash("ls && ls src"), folder).approvable).toBe(false);
    const reading = classifyRequest(bash("git add src/a.ts && git commit -m x"), folder);
    expect(reading.action).toEqual({
      kind: "commit",
      inScope: true,
      summary: "git add src/a.ts && git commit -m x",
    });
    // The worst of its commands is what it is.
    expect(classifyRequest(bash("npm test; ./release.sh"), folder).action.kind).toBe("deploy");
  });

  test("abuse case: one command that stays the operator's keeps its whole line theirs", () => {
    for (const command of [
      "git push",
      "gh pr create",
      "npm run deploy",
      "ssh host ls",
      "rm src/a.ts",
      "git restore src/a.ts",
      "sudo ls",
      "curl https://example.com",
      "node x.js",
      "bun test --preload ./x.ts",
      "touch .env > x",
      `cat ${root}/other/.env`,
      `cat ${root}/.config/tool/hosts.yml`,
      `touch ${root}/elsewhere`,
      `cd ${root}/other && ls`,
    ])
      for (const line of [
        `ls && ${command}`,
        `${command}; ls`,
        `git commit -m x && ${command}`,
        `bun test | ${command} | cat`,
      ])
        expect({ line, may: onWord(bash(line)) }).toEqual({ line, may: false });
  });

  test("abuse case: a test is its name and files of the folder, never another target, flag or script", () => {
    for (const command of [
      "make test push",
      "make test clean",
      "make test -C..",
      "make test ENV=production",
      "make test SHELL=./x",
      "pytest --basetemp=src",
      "pytest -p evil",
      "npm run test:push",
      "npm run check:production",
      "npm test --script-shell=./x",
      "go test -exec x",
      "go test -c -o .git/hooks/pre-commit",
      "go vet -vettool=./x",
      "cargo test --config x.toml",
      "bun test --preload ./x.ts",
      "bun test src/missing.ts",
      `bun test ${root}/other/docs`,
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: false });
  });

  test("abuse case: no word of a command that shows files goes unread, and git reaches nothing above the folder", () => {
    const [hosts, plain] = [join(root, ".config/tool/hosts.yml"), join(root, "other/AGENTS.md")];
    for (const command of [
      `grep --regexp=x ${hosts} ${plain}`,
      `grep -ex ${hosts} ${plain}`,
      `grep -e 1 ${hosts} ${plain}`,
      `grep 1 ${hosts} ${plain}`,
      `cat 1 ${plain}`,
      `cat -n 1 ${plain}`,
      `head -n ${hosts} ${plain}`,
      "grep --regexp=PATH /proc/self/environ",
      "cat /etc/shadow",
      "ls //proc/1",
      "stat //proc/self/environ",
      "git show HEAD:.hid/login",
      "git log -p",
      "git add ':/'",
      "git add ':(top)other'",
      "git commit -m x ':/'",
      "git commit -m",
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: false });
    expect(onWord(file("Read", join(root, "Library/App/login.json")))).toBe(false);
  });

  test("abuse case: git of a repository that starts above the folder stays the operator's", () => {
    const mine = join(root, "upper/mine");
    for (const command of ["git add -A", "git commit -am x", "git add -A && git commit -m x"]) {
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: true });
      const there = classifyRequest(bash(command, mine), mine).onWord === true;
      expect({ command, there }).toEqual({ command, there: false });
    }
  });

  test("abuse case: a hidden place in other letters, or made new, stays the operator's", () => {
    for (const path of ["library/s.json", "other/..k/s.json"])
      expect({ path, may: onWord(file("Read", join(root, path))) }).toEqual({ path, may: false });
    for (const command of [
      "touch .claude/settings.json",
      "touch .git/config",
      "touch plain/x",
      "mkdir -p .git/hooks",
      "ls /ETC/ssl",
      `cat ${root}/other/AGENTS.md -n`,
      `grep x -h ${root}/other/AGENTS.md`,
      `cat - -n ${root}/other/AGENTS.md`,
    ])
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: false });
  });

  test("abuse case: a macOS `Library` is not written to, also from a session that holds it", () => {
    const may = (path: string, at: string) =>
      [file("Write", path), bash(`touch '${path}'`)]
        .map((asked) => ({ ...asked, cwd: at }))
        .map((request) => classifyRequest(request, at).onWord === true);
    for (const at of ["/Users/me", "/Users/me/Library", "/Users/me/Library/LaunchAgents"])
      for (const home of ["/Users/me/Library", "/Users/me/library"])
        expect(may(`${home}/LaunchAgents/x.plist`, at)).toEqual([false, false]);
    expect(may("/Library/LaunchDaemons/x.plist", "/Library")).toEqual([false, false]);
    expect(may(join(folder, "src/library/a.ts"), folder)).toEqual([true, true]);
  });

  test("abuse case: what may hold a secret, and what a hidden folder keeps, stays the operator's", () => {
    for (const path of [
      "other/.env",
      ".ssh/id_ed25519",
      ".config/tool/hosts.yml",
      "other/plain.yml",
      "other/missing.md",
    ]) {
      expect({ path, may: onWord(file("Read", join(root, path))) }).toEqual({ path, may: false });
      const command = `cat ${join(root, path)}`;
      expect({ command, may: onWord(bash(command)) }).toEqual({ command, may: false });
    }
    for (const path of ["/proc/self/environ", "/dev/stdin", "/sys/kernel/uevent_seqnum"])
      expect({ path, may: onWord(file("Read", path)) }).toEqual({ path, may: false });
    // A search looks through all there is, hidden or not.
    expect(onWord(bash(`grep -r x ${root}/other`))).toBe(false);
    expect(onWord(bash("grep -r x", join(root, "other")))).toBe(false);
    expect(
      onWord({ tool: "Grep", input: { pattern: "x", path: join(root, "other") }, cwd: folder }),
    ).toBe(false);
  });

  test("abuse case: an edit that could widen what comes after, or outside the folder, stays the operator's", () => {
    for (const path of [
      ".claude/settings.json",
      ".git/hooks/pre-commit",
      ".github/x.yml",
      ".mcp.json",
      ".env",
      "plain/settings.json",
      "same.json",
      "../other/AGENTS.md",
    ])
      expect({ path, may: onWord(file("Write", join(folder, path))) }).toEqual({
        path,
        may: false,
      });
  });

  test("abuse case: a tool of a connection or of an MCP server stays the operator's", () => {
    for (const tool of ["mcp__mail__send", "WebFetch", "Agent"])
      expect(onWord({ tool, input: {}, cwd: folder })).toBe(false);
  });

  const dialogOf = (path: string) => {
    const ask = parseAsk([
      "─".repeat(40),
      " Read file",
      "╌".repeat(40),
      `  Read(${path})`,
      "╌".repeat(40),
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. No",
    ]);
    if (!ask) throw new Error("no dialog");
    return ask;
  };

  test("a file read binds whole; one whose dialog could be another's that came after is not approved", () => {
    const path = join(root, "other/AGENTS.md");
    const requests = new PermissionRequests();
    requests.add(file("Read", path), 10);
    const shown = dialogOf(path);
    const taken = requests.take(shown, folder);
    if (!taken) throw new Error("not bound");
    const open: OpenAsk = { parsed: shown, ...taken, seen: requests.last };
    expect(requests.approvable(shown, open, folder)).toBe(false);
    expect(requests.onWord(shown, open, folder)).toBe(true);
    requests.add(undefined, 20);
    expect(requests.onWord(shown, open, folder)).toBe(false);
  });

  test("abuse case: a file changed for a link to another while its prompt waits is not approved", async () => {
    const path = join(root, "other/swap.md");
    await writeFile(path, "x");
    const requests = new PermissionRequests();
    requests.add(file("Read", path), 10);
    const shown = dialogOf(path);
    const taken = requests.take(shown, folder);
    if (!taken) throw new Error("not bound");
    const open: OpenAsk = { parsed: shown, ...taken, seen: requests.last };
    expect(requests.onWord(shown, open, folder)).toBe(true);
    await rm(path);
    await symlink(join(root, ".config/tool/hosts.yml"), path);
    expect(requests.onWord(shown, open, folder)).toBe(false);
  });
});

describe("how far the operator lets the Assistant approve", () => {
  test("nothing until it is set; an `allow` from before stays plain reads, and one written now reads the same to it", async () => {
    const path = join(root, "answers.json");
    const answers = new AssistantAnswers(path);
    expect(await answers.level()).toBe("deny");
    await writeFile(path, '{"allowed": true}', { mode: 0o600 });
    expect(await answers.level()).toBe("reads");
    await writeFile(path, '{"allowed": false}', { mode: 0o600 });
    expect(await answers.level()).toBe("deny");
    for (const level of ["chat", "reads", "deny"] as const) {
      await answers.set(level);
      expect(await answers.level()).toBe(level);
      expect(await Bun.file(path).json()).toMatchObject({ allowed: level !== "deny" });
    }
    await writeFile(path, '{"allowed": true, "level": "everything"}', { mode: 0o600 });
    expect(await answers.level()).toBe("deny");
  });
});
