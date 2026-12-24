import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { namedAsRead, type PermissionLevel } from "@devpit/protocol";
import { classifyRequest } from "../src/sessions/action.ts";
import { guard, guardHook } from "../src/sessions/guard.ts";
import { CHANGES } from "../src/sessions/mcp-reads.ts";
import { secretGlob, secretName } from "../src/sessions/secret-names.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
/** The session's folder, another the node allows the agent, and one it does not. */
let own: string;
let other: string;
let closed: string;

beforeAll(async () => {
  home = await tempHome("dpn-reads-");
  const root = await realpath(home.home);
  [own, other, closed] = ["own", "other", "closed"].map((n) => join(root, n)) as [
    string,
    string,
    string,
  ];
  for (const folder of [own, other, closed]) {
    await mkdir(join(folder, "docs"), { recursive: true });
    await writeFile(join(folder, "docs", "a.md"), "x\n");
    await writeFile(join(folder, "docs", "b.md"), "y\n");
    await writeFile(join(folder, ".env"), "KEY=1\n");
    await writeFile(join(folder, "README.md"), "z\n");
  }
  const git = join(own, ".git");
  for (const name of ["objects", "refs"]) await mkdir(join(git, name), { recursive: true });
  await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n");
  await symlink(closed, join(own, "out"));
  await symlink(join(closed, "README.md"), join(other, "docs", "led.txt"));
  await symlink(join(own, ".env"), join(own, "docs", "plain.txt"));
});
afterAll(() => home.cleanup());

test("a mission's tool of a word that changes something, before its last part, is no read", () => {
  expect(namedAsRead("mcp__hub__orders__get_one")).toBe(true);
  for (const word of CHANGES)
    expect([word, namedAsRead(`mcp__hub__${word}__get_one`)]).toEqual([word, false]);
});

const judge = (
  tool: string,
  toolInput: Record<string, unknown>,
  { level = "ask", cwd = own }: { level?: PermissionLevel; cwd?: string } = {},
) => guard({ level, folder: own, folders: [other, own], tool, toolInput, cwd });
const bash = (command: string, on: { level?: PermissionLevel; cwd?: string } = {}) =>
  judge("Bash", { command }, on);

describe("reads in the folders the node allows the agent", () => {
  test("a plain read in another allowed folder is not asked about, at ask and default", () => {
    for (const level of ["ask", "default"] as const) {
      const on = { level };
      expect(judge("Read", { file_path: join(other, "README.md") }, on)?.decision).toBe("allow");
      expect(judge("Glob", { pattern: "**/*.md", path: other }, on)?.decision).toBe("allow");
      expect(judge("Grep", { pattern: "x", path: join(other, "docs") }, on)?.decision).toBe(
        "allow",
      );
      expect(bash(`cat ${other}/README.md`, on)?.decision).toBe("allow");
      expect(bash(`grep -rn x ${other}/docs`, on)?.decision).toBe("allow");
      // In the session's own it stays the CLI's to say, as before.
      expect(judge("Read", { file_path: join(own, "README.md") }, on)).toBeUndefined();
      expect(bash("cat README.md", on)).toBeUndefined();
    }
  });

  test("abuse case: a folder that is not allowed, or a link to it, still asks", () => {
    expect(judge("Read", { file_path: join(closed, "README.md") })?.rule).toBe("outside_folder");
    expect(judge("Read", { file_path: join(own, "out", "README.md") })?.rule).toBe(
      "outside_folder",
    );
    expect(judge("Read", { file_path: join(other, "docs", "led.txt") })?.rule).toBe(
      "outside_folder",
    );
    for (const command of [
      `cat ${closed}/README.md`,
      `cat ${other}/../closed/README.md`,
      `cat ${other}/docs/led.txt`,
      `ls ${closed}`,
      `find ${own}/out`,
    ])
      expect({ command, decision: bash(command)?.decision }).toEqual({ command, decision: "ask" });
  });

  test("abuse case: an edit, git and the read-only level get nothing from the other folders", () => {
    const file = { file_path: join(other, "README.md") };
    for (const level of ["ask", "default"] as const)
      expect(judge("Edit", file, { level })?.decision).toBe("ask");
    expect(judge("Read", file, { level: "read-only" })?.decision).toBe("ask");
    expect(bash(`cat ${other}/README.md`, { level: "read-only" })?.decision).toBe("ask");
    expect(bash("git status", { cwd: other })?.decision).toBe("ask");
    expect(bash("git status")).toBeUndefined();
  });
});

describe("a line of several commands", () => {
  /** A clean repository's answer; the real one is asked in `git-programs.test.ts`. */
  const line = (
    command: string,
    on: { level?: PermissionLevel; cwd?: string; runs?: boolean } = {},
  ) =>
    guard({
      level: on.level ?? "default",
      folder: own,
      folders: [other, own],
      tool: "Bash",
      toolInput: { command },
      cwd: on.cwd ?? own,
      mayRun: () => on.runs ?? false,
    });
  const passes = (commands: string[]) => {
    for (const command of commands)
      for (const level of ["ask", "default"] as const)
        expect({ command, decision: line(command, { level })?.decision }).toEqual({
          command,
          decision: "allow",
        });
  };
  const asks = (commands: string[], rule: "command" | "secret" = "command") => {
    for (const command of commands)
      expect({ command, rule: line(command)?.rule }).toEqual({ command, rule });
  };

  test("is not asked about when each of its commands would not be", () => {
    passes([
      "ls -la README.md && git status --short",
      "pwd && ls",
      "git log --oneline -1; git status --short",
      "cat README.md | head -2",
      "git diff | head -5",
      "grep -rn x . | head -3",
      "wc -l README.md && cat README.md",
      "ls\ngit status\n\npwd",
      "ls &&\n  pwd;",
      "ls docs || pwd",
      "ls 2>/dev/null",
      "ls docs 2>&1 | tail -3",
      "grep -rn 'a && b; c | d' docs | wc -l",
      `cat ${other}/README.md | head`,
    ]);
  });

  test("text filters are read with their own flags", () => {
    passes([
      "cat README.md | sort -rn -k2 | uniq -c | sort -k 1,1 -t ' '",
      "cat README.md | cut -d' ' -f1 | tr 'a-z' 'A-Z'",
      "cat README.md | cut -d ' ' -f 1,2 | tr -d '\\n'",
      "cat README.md | cut -d/ -f2 | tr / _",
      "cat README.md | uniq -f 1",
    ]);
    for (const command of ["sort README.md", "uniq -c README.md", "cut -c1-9 README.md"])
      expect({ command, asked: line(command) }).toEqual({ command, asked: undefined });
  });

  test("a first `cd` moves what follows it", () => {
    passes([
      `cd ${other} && ls`,
      "cd ./docs && cat a.md",
      `cd ${own} && git status && git diff | head`,
      "ls && cd ./docs && cat a.md; pwd",
    ]);
    asks([`cd ${other} && cat .env`], "secret");
    asks([
      `cd ${other}`,
      `cd ${closed} && ls`,
      `cd ${own}/out && ls`,
      `cd ${other} && cat ../closed/README.md`,
      // Git elsewhere than in the session's folder asks alone too.
      `cd ${other} && git status`,
      // The folder before it and the one after: it may have failed.
      `cd ${other}/docs; cat ../README.md`,
      `cd ${other}/docs || ls`,
      `cd ${other} | ls`,
      `ls | cd ${other} && ls`,
      `ls || cd ${other} && ls`,
      // Where these lead is the shell's to say: `CDPATH`, the way it came, its list of folders.
      "cd docs && ls",
      "cd .. && ls",
      "cd ./docs/.. && ls",
      "cd - && ls",
      "cd +1 && ls",
      "cd && ls",
      "cd '' && ls",
      "cd -P ./docs && ls",
      `cd ${own} ${other} && ls`,
      `cd ${own}/missing && ls`,
      `cd ${own}/README.md && ls`,
    ]);
  });

  test("abuse case: after a `cd` that may not have run, a command is judged in both folders", () => {
    // Inside from `docs/..`, outside from the session's own folder.
    expect(line("cd ./docs && cat ../README.md")?.decision).toBe("allow");
    for (const op of [";", "||", "\n"])
      expect(line(`cd ./docs && ls ${op} cat ../README.md`)?.rule).toBe("command");
  });

  test("abuse case: one that asks alone has the whole line ask, wherever it stands", () => {
    const alone = [
      "touch x",
      "rm README.md",
      "tee x",
      "sort -o x README.md",
      "sort --output=x README.md",
      "sort --compress-program=./x README.md",
      "sort --files0-from=x",
      "uniq README.md x",
      "uniq README.md -c",
      "uniq +1 x",
      "cut -f1 /etc/passwd",
      "sh",
      "./x",
      "npm test",
      "sed -n 1p README.md",
      "awk 1 README.md",
      "xargs cat",
      "find . -delete",
      "find . -exec cat x",
      "curl https://example.com",
      "ssh host ls",
      "git push",
      "git -c core.pager=x log",
      `cat ${closed}/README.md`,
      "cat out/README.md",
      "FOO=1 ls",
      "export A=1",
      "alias ls=x",
      "time ls",
      "eval ls",
    ];
    for (const op of ["&&", "||", ";", "|", "\n"])
      asks(alone.flatMap((c) => [`${c} ${op} ls`, `ls ${op} ${c}`, `ls ${op} ${c} ${op} pwd`]));
    asks(["cat .env | head", "ls && cat docs/plain.txt"], "secret");
    for (const command of ["ls && git status", "git diff | head", "cat README.md; git log"])
      expect({ command, rule: line(command, { runs: true })?.rule }).toEqual({
        command,
        rule: "command",
      });
  });

  test("abuse case: what the node does not read with certainty asks", () => {
    asks([
      "ls > x",
      "ls >> x",
      "ls 2> x",
      "ls 2>/dev/null/x",
      "ls 2>/dev/nullx",
      "ls x2>/dev/null",
      "ls 'a'2>/dev/null",
      "ls >/dev/null",
      "ls &>/dev/null",
      "ls 2>&1x",
      "ls 2>&10",
      "ls < README.md && pwd",
      "cat <<x\nls\nx",
      "cat <(ls) && ls",
      "ls && echo $(pwd)",
      "ls && echo `pwd`",
      'ls && echo "$(pwd)"',
      "ls && echo $HOME",
      "ls & pwd",
      "ls |& cat",
      "ls &",
      "(ls && pwd)",
      "{ ls; pwd; }",
      "ls() { pwd; }; ls",
      "ls && cat docs/*.md",
      "ls && echo a\\;b",
      "ls && echo 'a",
      "ls 'a' && echo b' ; rm x",
      "ls # ' \n rm x '",
      "echo 'a'';rm x;'b' && ls",
      "! ls && pwd",
      "ls &&",
      "ls |",
      "&& ls",
      "ls && && pwd",
      "ls ;; pwd",
      "ls | | cat",
      "ls\r\npwd",
      "ls \u00a0&& pwd",
      "if ls; then pwd; fi",
      "for a in b; do ls; done",
    ]);
  });

  test("abuse case: a separator that is another flag's value hides no file", async () => {
    await symlink(join(closed, "README.md"), join(own, "x"));
    for (const command of [
      "cut --output-delimiter -d x -c 1-200",
      "cut -sd -d x -f1",
      "cut -sf -d x",
      "sort --key -t x",
      "sort -rk -t x",
    ])
      for (const line of [command, `${command} | cat`])
        expect({ line, rule: bash(line)?.rule }).toEqual({ line, rule: "command" });
    await rm(join(own, "x"));
  });

  test("abuse case: a line looks through folders no further than one command does", async () => {
    const wide = join(other, "many");
    await mkdir(wide);
    await Promise.all(
      Array.from({ length: 3000 }, (_, n) => writeFile(join(wide, `${n}.txt`), "")),
    );
    const search = (times: number) => line(Array(times).fill(`grep -rn x ${wide}`).join("; "));
    expect(search(3)?.decision).toBe("allow");
    expect(search(12)?.rule).toBe("secret");
    await rm(wide, { recursive: true });
  });

  test("abuse case: a very long line is asked about before it is looked at", () => {
    const from = performance.now();
    asks([Array(5000).fill("ls").join(";"), Array(40).fill("grep -rn x .").join(" && ")]);
    expect(performance.now() - from).toBeLessThan(500);
  });

  test("the Assistant may still approve nothing of it", () => {
    for (const command of [
      "ls | head",
      `cat ${other}/README.md`,
      "cat docs/*.md",
      "sed -n 1p README.md",
      "cat .env",
      "cat docs/plain.txt",
    ]) {
      const request = { tool: "Bash", input: { command }, cwd: own };
      expect({ command, may: classifyRequest(request, own).approvable }).toEqual({
        command,
        may: false,
      });
    }
    const read = (path: string) =>
      classifyRequest({ tool: "Read", input: { file_path: path }, cwd: own }, own).approvable;
    expect(read(join(own, "README.md"))).toBe(true);
    expect(read(join(own, ".env"))).toBe(false);
    expect(read(join(own, "docs", "plain.txt"))).toBe(false);
    expect(read(join(other, "README.md"))).toBe(false);
  });
});

describe("a file whose name says it holds a secret", () => {
  test("asks at every guarded level, in the session's own folder too", () => {
    for (const level of ["read-only", "ask", "default"] as const) {
      const on = { level };
      expect(judge("Read", { file_path: join(own, ".env") }, on)?.rule).toBe("secret");
      // By the name its link leads to.
      expect(judge("Read", { file_path: join(own, "docs", "plain.txt") }, on)?.rule).toBe("secret");
      expect(judge("Grep", { pattern: "", path: join(own, ".env") }, on)?.rule).toBe("secret");
      expect(judge("Grep", { pattern: "", glob: "**/.env*" }, on)?.rule).toBe("secret");
      for (const command of [
        "cat .env",
        "cat docs/plain.txt",
        "head -5 docs/../.env",
        "grep -n KEY .env",
        "grep -r --include=.env KEY .",
        "grep -r --include '*.pem' KEY .",
        "git show HEAD:.env",
        "git show HEAD -- gone/.env",
      ])
        expect({ command, rule: bash(command, on)?.rule }).toEqual({ command, rule: "secret" });
    }
    for (const command of [`cat README.md ${other}/.env`, `head ${other}/.env`])
      expect({ command, rule: bash(command)?.rule }).toEqual({ command, rule: "secret" });
  });

  test("its name alone is no secret, nor is a word that is searched for", () => {
    for (const command of [
      "ls -la .env",
      "find . -name .env",
      "grep -rn process.env docs",
      "grep -rn password docs",
      "git log --oneline -5",
    ])
      expect({ command, asked: bash(command) }).toEqual({ command, asked: undefined });
    expect(judge("Glob", { pattern: "**/.env" })).toBeUndefined();
  });

  test("a search through another folder asks when it would pass over one", () => {
    expect(judge("Grep", { pattern: "x", path: other })?.rule).toBe("secret");
    expect(bash(`grep -rn x ${other}`)?.rule).toBe("secret");
    expect(bash("grep -rn x", { cwd: other })?.rule).toBe("secret");
    // Some greps look in a folder they are given with no flag for it.
    expect(bash(`grep x ${other}`)?.rule).toBe("secret");
    expect(bash("grep -n x docs/a.md", { cwd: other })?.decision).toBe("allow");
    // In its own folder it goes on as it was.
    expect(judge("Grep", { pattern: "x" })).toBeUndefined();
    expect(bash("grep -rn x .")).toBeUndefined();
  });

  test("abuse case: a search inside a folder of secrets, where no file's own name says so", async () => {
    const kube = join(other, "docs", ".kube");
    await mkdir(kube, { recursive: true });
    await writeFile(join(kube, "config"), "token: x\n");
    expect(bash("grep -rn token", { cwd: kube })?.rule).toBe("secret");
    expect(bash(`grep -rn token ${kube}`)?.rule).toBe("secret");
    expect(bash("cat config", { cwd: kube })?.rule).toBe("secret");
    expect(judge("Grep", { pattern: "token" }, { cwd: kube })?.rule).toBe("secret");
    expect(judge("Grep", { pattern: "x", path: join(other, "docs") })?.rule).toBe("secret");
    await rm(kube, { recursive: true });
  });

  test("abuse case: the same folder many times over is looked through once, and all of them to a limit", async () => {
    const wide = join(other, "wide");
    for (let i = 0; i < 12; i++) {
      await mkdir(join(wide, `d${i}`), { recursive: true });
      await Promise.all(
        Array.from({ length: 2000 }, (_, n) => writeFile(join(wide, `d${i}`, `${n}.txt`), "")),
      );
    }
    const from = performance.now();
    const many = (names: string[]) => bash(`grep -rn x ${names.join(" ")}`, { cwd: wide });
    expect(many(Array(5000).fill("d1"))?.rule).toBe("secret");
    expect(bash(`grep -h x ${Array(4000).fill("d1").join(" ")}`, { cwd: wide })?.decision).toBe(
      "allow",
    );
    expect(performance.now() - from).toBeLessThan(2000);
    await rm(wide, { recursive: true });
  });

  test("the names", () => {
    for (const name of [
      ".env",
      ".env.local",
      ".env.production",
      "prod.env",
      ".envrc",
      "a/.ssh/config",
      "id_ed25519",
      "server.pem",
      "tls.key",
      ".npmrc",
      ".netrc",
      "credentials.json",
      ".credentials.json",
      "client_secret_1.json",
      "secrets.yaml",
      "secrets/db",
      "api-key.txt",
      "token",
      "service-account.json",
      "prod.tfvars",
      ".git-credentials",
      // A Mac's disk opens the plain name by these.
      "\u017fecrets/prod.yml",
      ".\u00dfh/config",
      "id_r\u017fa",
    ])
      expect({ name, secret: secretName(name) }).toEqual({ name, secret: true });
    for (const name of [
      ".env.example",
      ".env.local.example",
      "id_ed25519.pub",
      "src/secrets.ts",
      "token.go",
      "tokenizer.json",
      "environment.md",
      "keys.md",
      "README.md",
      "docs/monkey.txt",
      "docs/a\u00e7\u00e3o.md",
    ])
      expect({ name, secret: secretName(name) }).toEqual({ name, secret: false });
    for (const glob of ["*.pem", "{a,.env}", ".env*", "src/**/credentials.*"])
      expect({ glob, secret: secretGlob(glob) }).toEqual({ glob, secret: true });
    for (const glob of ["*.ts", "**/*.{md,json}", "*"])
      expect({ glob, secret: secretGlob(glob) }).toEqual({ glob, secret: false });
  });
});

describe("the guard's hook", () => {
  const asked = (rest: string[], path: string) =>
    guardHook(
      "ask",
      own,
      JSON.stringify({ tool_name: "Read", tool_input: { file_path: path }, cwd: own }),
      rest,
    )?.hookSpecificOutput.permissionDecision;

  test("reads the folders as they are at each call; with none to read, only the session's own", async () => {
    const file = join(own, "..", "folders.json");
    const readme = join(other, "README.md");
    expect(asked([`--folders=${file}`], readme)).toBe("ask");
    await writeFile(file, JSON.stringify({ folders: [own, other] }));
    expect(asked([`--folders=${file}`], readme)).toBe("allow");
    expect(asked([`--folders=${file}`, "composio"], readme)).toBe("allow");
    // A session of a node from before it names only its connections.
    expect(asked(["composio"], readme)).toBe("ask");
    await writeFile(file, JSON.stringify({ folders: [own] }));
    expect(asked([`--folders=${file}`], readme)).toBe("ask");
    for (const bad of ["{", "[]", '{"folders":"/"}', '{"folders":["/"]}', '{"folders":[1,".."]}']) {
      await writeFile(file, bad);
      expect({ bad, asked: asked([`--folders=${file}`], readme) }).toEqual({ bad, asked: "ask" });
    }
    expect(asked([`--folders=${file}`], join(own, "README.md"))).toBeUndefined();
  });

  /** What the guard says of a command and of an edit in the session's folder; `cli` is the CLI's own word. */
  const judged = async (
    started: PermissionLevel,
    kept: Record<string, unknown>,
    call: Record<string, unknown>,
  ) => {
    const file = join(own, "..", "kept.json");
    await writeFile(file, JSON.stringify({ folders: [own], ...kept }));
    const say = (tool_name: string, tool_input: Record<string, unknown>) =>
      guardHook(started, own, JSON.stringify({ tool_name, tool_input, cwd: own, ...call }), [
        `--folders=${file}`,
      ])?.hookSpecificOutput.permissionDecision ?? "cli";
    return [
      say("Bash", { command: "touch a.txt" }),
      say("Write", { file_path: join(own, "a.txt") }),
    ].join(" ");
  };

  test("follows the mode the operator switched the session to, up to the node's ceiling", async () => {
    const at = (permission_mode: string, ceiling: string, started: PermissionLevel = "ask") =>
      judged(started, { ceiling }, { permission_mode });
    expect(await at("default", "auto")).toBe("ask ask");
    expect(await at("acceptEdits", "auto")).toBe("ask cli");
    expect(await at("auto", "auto")).toBe("cli cli");
    expect(await at("auto", "full")).toBe("cli cli");
    expect(await at("auto", "default")).toBe("ask cli");
    expect(await at("auto", "ask")).toBe("ask ask");
    // And down again.
    expect(await at("default", "auto", "default")).toBe("ask ask");
    expect(
      await judged("ask", { level: "auto", ceiling: "auto" }, { permission_mode: "default" }),
    ).toBe("ask ask");
  });

  test("abuse case: nothing but the operator's switch, within a known ceiling, has it ask less", async () => {
    const auto = { permission_mode: "auto" };
    // No ceiling the node wrote down.
    expect(await judged("ask", {}, auto)).toBe("ask ask");
    expect(await judged("ask", { level: "auto" }, auto)).toBe("ask ask");
    expect(await judged("ask", { ceiling: "root" }, auto)).toBe("ask ask");
    // A mode no session is switched to, or the node does not know.
    for (const permission_mode of ["bypassPermissions", "dontAsk", "plan", "toString", 3, ["auto"]])
      expect({
        permission_mode,
        judged: await judged("ask", { ceiling: "full" }, { permission_mode }),
      }).toEqual({ permission_mode, judged: "ask ask" });
    // A subagent's own mode, which a file of the repository names.
    const sub = { ...auto, agent_id: "a1" };
    expect(await judged("ask", { ceiling: "full" }, sub)).toBe("ask ask");
    expect(await judged("ask", { level: "ask", ceiling: "full" }, sub)).toBe("ask ask");
    expect(await judged("ask", { level: "auto", ceiling: "default" }, sub)).toBe("ask cli");
    // It goes as far as the session itself.
    expect(await judged("ask", { level: "auto", ceiling: "auto" }, sub)).toBe("cli cli");
    // An agent that only reads goes on only reading.
    expect(await judged("read-only", { level: "auto", ceiling: "full" }, auto)).toBe("ask deny");
  });
});
