import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../../src/exec.ts";
import { GIT_MISSING, gitBash } from "../../src/git-bash.ts";
import { childEnv, claudeTurnArgs } from "../../src/turns.ts";
import { programPath } from "../../src/windows/programs.ts";
import { back, type Place, place, windows } from "./place.ts";

describe.skipIf(!windows)("Git for Windows", () => {
  let at: Place;
  beforeAll(() => {
    at = place();
  });
  afterAll(() => at.drop());
  const SYSTEM = "C:\\Windows\\System32";

  test("its Bash is found, and is the one that runs", () => {
    const found = gitBash();
    if ("missing" in found) throw new Error(found.missing);
    expect(found.path).toEndWith("\\bin\\bash.exe");
    const said = spawnSync(found.path, ["-c", "uname -o; type -p cat"], { encoding: "utf8" });
    expect(said.stdout).toContain("Msys");
    expect(said.stdout).toContain("/usr/bin/cat");
  });

  test("abuse case: without it there is none, whatever bash there is besides", () => {
    const bare = { PATH: SYSTEM, ProgramFiles: back(at.root), LOCALAPPDATA: back(at.root) };
    expect(gitBash(bare)).toEqual({ missing: GIT_MISSING });
    const fake = join(at.root, "fake", "bin");
    mkdirSync(fake, { recursive: true });
    copyFileSync(`${SYSTEM}\\whoami.exe`, join(fake, "bash.exe"));
    expect(gitBash({ ...bare, CLAUDE_CODE_GIT_BASH_PATH: join(fake, "bash.exe") })).toEqual({
      missing: GIT_MISSING,
    });
    expect(gitBash({ ...bare, CLAUDE_CODE_GIT_BASH_PATH: `${SYSTEM}\\bash.exe` })).toEqual({
      missing: GIT_MISSING,
    });
  });

  test("abuse case: a CLI gets that Bash and no PowerShell, whatever the environment said", () => {
    const env = childEnv({
      ...process.env,
      claude_code_shell: `${SYSTEM}\\bash.exe`,
      CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
      BASH_ENV: "C:\\x",
    });
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toEndWith("\\bin\\bash.exe");
    expect(env.CLAUDE_CODE_USE_POWERSHELL_TOOL).toBe("0");
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe("1");
    expect(env.PATH).toBeString();
    expect(
      Object.entries(env).filter(([key]) => key.toUpperCase() === "CLAUDE_CODE_SHELL"),
    ).toEqual([["CLAUDE_CODE_SHELL", ""]]);
    expect(env).not.toHaveProperty("BASH_ENV");
    const args = claudeTurnArgs({
      bin: "claude",
      configPath: "x",
      strict: true,
      allowedServers: [],
      promptPath: "x",
    });
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe("PowerShell");
  });

  test("abuse case: a program is never taken from the folder it runs in", async () => {
    copyFileSync(`${SYSTEM}\\whoami.exe`, join(at.work, "git.exe"));
    writeFileSync(join(at.work, "only-here.exe"), "x");
    const ran = await exec(["git", "--version"], { cwd: back(at.work) });
    expect(ran.stdout).toStartWith("git version");
    for (const name of [
      "only-here",
      ".\\only-here",
      "..\\x",
      "\\\\localhost\\c$\\x.exe",
      "C:x.exe",
    ])
      expect(programPath(name, { PATH: `.;;src;${SYSTEM}` }), name).toBeUndefined();
    expect(programPath("whoami", { Path: `.;"${SYSTEM}\\"` })).toBe(`${SYSTEM}\\whoami.exe`);
    await expect(exec(["only-here"], { cwd: back(at.work) })).rejects.toThrow("not found");
  });
});
