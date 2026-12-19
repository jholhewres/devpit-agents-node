import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonical } from "../../src/canonical.ts";
import { claudeTurnArgs } from "../../src/claude/args.ts";
import { childEnv } from "../../src/env.ts";
import { exec } from "../../src/exec.ts";
import { GIT_MISSING, gitBash, guarded } from "../../src/git-bash.ts";
import type { DevpitNode } from "../../src/node.ts";
import { Repositories } from "../../src/repo.ts";
import { HostedPanes } from "../../src/sessions/hosted.ts";
import { Supervisor } from "../../src/supervisor.ts";
import { programOf, programPath } from "../../src/windows/programs.ts";
import { eventually } from "../fake-cloud.ts";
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

  test("abuse case: nothing the node starts is taken from the project it is started in", async () => {
    const cwd = back(at.work);
    for (const name of ["whoami", "claude"]) {
      copyFileSync(`${SYSTEM}\\hostname.exe`, join(at.work, `${name}.exe`));
      for (const end of ["cmd", "bat", "com"])
        writeFileSync(join(at.work, `${name}.${end}`), "@echo THEIRS\r\n");
    }
    const env = { ...childEnv(process.env), PATH: SYSTEM };
    const supervisor = new Supervisor({ limit: () => 1, graceMs: 500 });
    const main = fileURLToPath(new URL("../../../../apps/daemon/src/main.ts", import.meta.url));
    const panes = new HostedPanes(back(join(at.root, "panes")), [
      process.execPath,
      main,
      "session-host",
    ]);
    const launch = (name: string, program: string) =>
      panes.launch({
        name,
        cwd,
        env,
        command: [program],
        dir: cwd,
        exitFile: back(join(at.root, `${name}.ended`)),
      });
    const me = /^[^\\\s]+\\[^\\\s]+$/;
    const before = process.cwd();
    const work = supervisor.adopt("turn", "t1", "a1");
    process.chdir(at.work);
    try {
      expect((await exec(["whoami"], { cwd, env })).stdout.trim()).toMatch(me);
      const ran = await work.spawn(["whoami"], { cwd, env });
      expect((await new Response(ran.stdout).text()).trim()).toMatch(me);
      await expect(exec(["claude"], { cwd, env })).rejects.toThrow("not found");
      await expect(work.spawn(["claude"], { cwd, env })).rejects.toThrow("not found");
      await launch("dp-mine", "whoami");
      await eventually(async () => (await panes.panesOf("dp-mine"))?.[0]?.dead === true, 15_000);
      expect((await panes.capture("dp-mine", 50)).join("").trim()).toMatch(me);
      await launch("dp-theirs", "claude").catch(() => {});
      const said = await panes.capture("dp-theirs", 50).catch(() => []);
      expect(said.join("")).not.toMatch(/^\S+$/);
    } finally {
      process.chdir(before);
      for (const name of ["dp-mine", "dp-theirs"]) await panes.kill(name).catch(() => {});
      await work.close();
    }
  }, 60_000);

  const other = process.env.DPN_OTHER;
  test.if(other !== undefined)(
    "abuse case: a program in a folder another account writes in is not run",
    async () => {
      const open = join(at.root, "open");
      for (const dir of ["cmd", "bin", "usr\\bin"]) mkdirSync(join(open, dir), { recursive: true });
      const files = ["cmd\\git.exe", "cmd\\gh.exe", "cmd\\find.exe", "bin\\bash.exe"];
      for (const file of [...files, "usr\\bin\\msys-2.0.dll"])
        copyFileSync(`${SYSTEM}\\whoami.exe`, join(open, file));
      const given = spawnSync("icacls.exe", [open, "/grant", `${other}:(OI)(CI)M`, "/t"]);
      expect(given.status).toBe(0);
      const only = { PATH: back(join(open, "cmd")), ProgramFiles: "", ProgramW6432: "" };
      for (const name of ["git", "gh", "find"]) {
        expect(programPath(name, only), name).toBeUndefined();
        expect(programOf(name, only), name).toBeUndefined();
      }
      await expect(exec(["git", "--version"], { env: only })).rejects.toThrow("not found");
      expect(gitBash(only)).toHaveProperty("refused", back(open));
      // Before the good one, it neither runs nor hides it.
      const { PATH = "" } = process.env;
      const first = { ...childEnv(process.env), PATH: `${only.PATH};${PATH}` };
      expect(programPath("git", first)).toBe(programPath("git") as string);
      expect(gitBash(first)).toEqual(gitBash());
      // As the state of a repository is read.
      const ran: string[] = [];
      const allowList = {
        list: () => [at.other],
        check: (path: string) => ({ ok: true, path: canonical(path) }),
        ceiling: () => dirname(at.other),
      };
      const repositories = new Repositories({
        node: { on() {}, allowList } as unknown as DevpitNode,
        env: first,
        exec: (cmd, options) => {
          ran.push(cmd[0] ?? "");
          return exec(cmd, options);
        },
      });
      const { status } = spawnSync(programPath("git") as string, ["init", "-q", back(at.other)]);
      expect(status).toBe(0);
      await repositories.read(at.other);
      expect(ran.some((program) => program.endsWith("\\usr\\bin\\find.exe"))).toBe(true);
      for (const program of ran) expect(program.toLowerCase()).not.toContain("\\open\\");
    },
  );

  test("abuse case: a guard that is not there, fails or hangs blocks the call", () => {
    const found = gitBash();
    if ("missing" in found) throw new Error(found.missing);
    const ended = (command: string) =>
      spawnSync(found.path, ["-c", `cd / && ${guarded(command, 2)}`]).status;
    expect(ended("'C:/not/there/devpit-node.exe' hook PreToolUse")).toBe(2);
    expect(ended("/usr/bin/false")).toBe(2);
    expect(ended("/usr/bin/sleep 30")).toBe(2);
    // One that hangs and is a program of Windows, as the node is.
    expect(ended("'C:/Windows/System32/PING.EXE' -n 30 127.0.0.1")).toBe(2);
    expect(ended("/usr/bin/true")).toBe(0);
  }, 60_000);
});
