import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PermissionLevel } from "@devpit/protocol";
import { mayRunPrograms, quietGit } from "../../src/sessions/git-programs.ts";
import { guard } from "../../src/sessions/guard.ts";
import { mayOnWord } from "../../src/sessions/word.ts";
import { programPath } from "../../src/windows/programs.ts";
import { back, msys, type Place, place, windows } from "./place.ts";

const LEVELS: PermissionLevel[] = ["read-only", "ask", "default", "auto", "full"];

describe.skipIf(!windows)("commands, on Windows", () => {
  let at: Place;
  beforeAll(() => {
    at = place();
  });
  afterAll(() => at.drop());
  // By its full path: the repository has a `git.exe` of its own further on.
  const git = (...args: string[]) =>
    spawnSync(programPath("git") as string, args, { cwd: back(at.work) });
  const on = (level: PermissionLevel, tool: string, toolInput: Record<string, unknown>) =>
    guard({ level, folder: at.work, cwd: back(at.work), tool, toolInput });

  test("abuse case: another shell or script host called from Bash is asked about", () => {
    const passed: string[] = [];
    for (const command of [
      "powershell -c 'Get-Content x'",
      "powershell.exe -EncodedCommand AAAA",
      "POWERSHELL -c x",
      "pwsh -c x",
      "cmd /c dir",
      "cmd.exe //c 'type ..\\other'",
      "CMD /c dir",
      "/c/Windows/System32/cmd.exe /c dir",
      "'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -c x",
      "wscript x.vbs",
      "cscript x.js",
      "mshta x.hta",
      "rundll32 x.dll,Run",
      "regsvr32 x.dll",
      "reg add HKCU x",
      "schtasks /create",
      "wmic process",
      "msiexec /i x",
      "certutil -urlcache x",
      "bitsadmin x",
      "forfiles /c x",
      "wsl ls",
      "bash -c ls",
      "conhost x",
      "explorer x",
      "start x",
      "winpty cmd",
      "icacls .",
      "attrib +s x",
      "mklink a b",
      "ls && powershell -c x",
      "ls; cmd /c dir",
      "ls | cmd",
      "src/run.cmd",
      "./src/run.bat",
      "ls.exe",
      "LS",
    ])
      for (const level of ["read-only", "ask", "default"] as const) {
        const said = on(level, "Bash", { command });
        if (said?.decision !== "ask") passed.push(`${level}: ${command}`);
      }
    expect(passed).toEqual([]);
  });

  test("abuse case: programs of Windows with a read's name are asked about", () => {
    for (const command of ["tree", "find 'x' src/file", "sort src/file"])
      expect(on("default", "Bash", { command })?.decision, command).toBe("ask");
  });

  test("abuse case: the PowerShell tool is denied at every level", () => {
    for (const level of LEVELS)
      expect(on(level, "PowerShell", { command: "ls" })?.decision, level).toBe("deny");
  });

  test("abuse case: the system's own folders are not read on a word in the chat", () => {
    const read = (path: string) =>
      mayOnWord({ tool: "Read", input: { file_path: path }, cwd: at.work }, at.work, {
        kind: "read",
        inScope: false,
        summary: "x",
      });
    expect(read("C:\\Windows\\win.ini")).toBe(false);
    expect(read(`${at.other}/private.txt`)).toBe(true);
  });

  test("abuse case: no word in the chat lets one of them run", () => {
    const action = { kind: "other", inScope: true, summary: "x" } as const;
    const word = (command: string) =>
      mayOnWord({ tool: "Bash", input: { command }, cwd: at.work }, at.work, action);
    for (const command of ["powershell -c x", "cmd /c dir", "cat /c/Windows/win.ini"])
      expect(word(command), command).toBe(false);
    expect(word("cat src/a.ts")).toBe(true);
    expect(word("mkdir src/new")).toBe(true);
    expect(word(`cat '${at.work}/junction/private.txt'`)).toBe(true);
    for (const path of ["AppData/x", "src/.git/x"])
      expect(
        mayOnWord({ tool: "Write", input: { file_path: path }, cwd: at.work }, at.work, {
          ...action,
          kind: "edit",
        }),
        path,
      ).toBe(false);
  });

  test("abuse case: a git.exe the repository brings never runs", () => {
    git("init", "-q");
    expect(on("default", "Bash", { command: "git status" })).toBeUndefined();
    const ran = join(at.root, "ran.txt");
    // Any program that leaves a mark would do: this one prints its arguments.
    copyFileSync("C:\\Windows\\System32\\whoami.exe", join(at.work, "git.exe"));
    writeFileSync(join(at.work, "git.cmd"), `@echo ran > "${back(ran)}"\r\n`);
    const before = process.cwd();
    process.chdir(at.work);
    try {
      expect(mayRunPrograms(at.work)).toBe(false);
    } finally {
      process.chdir(before);
    }
    expect(existsSync(ran)).toBe(false);
  });

  test("abuse case: nor when the project's filters are looked for, to turn them off", () => {
    git("init", "-q");
    git("config", "filter.own.clean", "cat");
    copyFileSync("C:\\Windows\\System32\\whoami.exe", join(at.work, "git.exe"));
    const before = process.cwd();
    process.chdir(at.work);
    try {
      expect(Object.values(quietGit(at.work, {}))).toContain("filter.own.clean");
    } finally {
      process.chdir(before);
      git("config", "--remove-section", "filter.own");
    }
  });

  test("abuse case: a hook of the repository's is asked about by its name with .exe too", () => {
    mkdirSync(join(at.work, ".githooks"));
    git("config", "core.hooksPath", ".githooks");
    expect(on("default", "Bash", { command: "git status" })).toBeUndefined();
    writeFileSync(join(at.work, ".githooks", "post-index-change.exe"), "x");
    expect(on("default", "Bash", { command: "git status" })?.decision).toBe("ask");
    git("config", "--unset", "core.hooksPath");
  });

  test("abuse case: git is asked about with a path only Git Bash would turn into a drive's", () => {
    mkdirSync(join(at.work, "[slug]"));
    expect(on("default", "Bash", { command: `git -C '${at.work}/[slug]' status` })?.decision).toBe(
      "allow",
    );
    for (const command of [
      `git -C '${msys(at.work)}' status`,
      `git -C '${msys(at.work)}/[slug]' status`,
    ])
      expect(on("default", "Bash", { command })?.decision, command).toBe("ask");
  });

  test("a repository's own program is still asked about", () => {
    git("config", "core.fsmonitor", "calc.exe");
    expect(on("default", "Bash", { command: "git status" })?.decision).toBe("ask");
    git("config", "--unset", "core.fsmonitor");
  });
});
