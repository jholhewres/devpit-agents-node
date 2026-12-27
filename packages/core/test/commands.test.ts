import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_VAR,
  type ClaudeCommand,
  killRun,
  probeCommand,
  putCommand,
  setByCommand,
} from "../src/claude/commands.ts";
import { ClaudeProfiles, profileEnv } from "../src/claude/profiles.ts";
import { changeConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { fakeBin } from "./fake-bin.ts";
import { eventually } from "./fake-cloud.ts";

const KEY = "key_SECRET_q8Yk3l2Vw9";
const RC = `
echo "noise of the shell"; echo "more noise" >&2
glm() { ANTHROPIC_BASE_URL=https://api.example.com ANTHROPIC_AUTH_TOKEN=${KEY} CLAUDE_CONFIG_DIR="$HOME/.claude-glm" claude --dangerously-skip-permissions --model big "$@"; }
work() { CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude "$@"; }
alias again='CLAUDE_CONFIG_DIR="$HOME/.claude-again" claude'
deaf() { CLAUDE_CONFIG_DIR="$HOME/.claude-glm" claude; }
last() { claude --continue "$@"; }
sets() { claude --settings '{}' "$@"; }
whole() { "$HOME/bin/claude" "$@"; }
late() { sleep 20; claude "$@"; }
mode() { claude --permission-mode bypassPermissions --allowedTools Bash Edit --verbose "$@"; }
`;
const shells = ["zsh", "bash"].flatMap((name) => {
  const path = Bun.which(name);
  return path ? [[name, path] as const] : [];
});

describe.skipIf(process.platform === "win32").each(shells)("a command of %s", (_name, shell) => {
  let home: string;
  let node: string;
  let env: Record<string, string>;
  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "devpit-commands-")));
    node = join(home, "node");
    for (const rc of [".zshrc", ".bashrc", ".bash_profile"]) await writeFile(join(home, rc), RC);
    for (const each of ["", "-glm", "-work", "-again"])
      await mkdir(join(home, `.claude${each}`), { mode: 0o700 });
    await mkdir(node, { mode: 0o700 });
    await fakeBin(
      join(home, "bin"),
      "claude",
      `case "$*" in *"auth status --json") echo '{"loggedIn":true}'; exit;; esac
printf '%s\\n' "dir=$CLAUDE_CONFIG_DIR" "url=$ANTHROPIC_BASE_URL"; for a; do printf '<%s>' "$a"; done; echo
[ "$1" = wait ] && { echo $$ > "$HOME/pid"; exec sleep 60; }
[ "$1" = echo ] && cat
exit 7`,
    );
    env = { HOME: home, SHELL: shell, PATH: `${join(home, "bin")}:/usr/bin:/bin`, ZDOTDIR: home };
  }, 60_000);
  afterEach(() => rm(home, { recursive: true, force: true }), 60_000);
  setDefaultTimeout(60_000);

  const probe = (command: string, args?: string[]) =>
    probeCommand(node, env, { command, ...(args ? { args } : {}) });
  const envOf = (name: string, command: ClaudeCommand, dir: string) => {
    const at = join(home, dir);
    const program = putCommand(node, env, name, { ...command, dir: at }, join(home, "bin/claude"));
    if (!program) throw new Error("no program");
    return { program, env: profileEnv(env, at, program) as Record<string, string> };
  };

  test("is found with its folder, and one that skips permissions is told", async () => {
    expect(await probe("glm")).toEqual({ ok: true, dir: join(home, ".claude-glm"), skips: true });
    expect(await probe("work")).toEqual({
      ok: true,
      dir: join(home, ".claude-work"),
      skips: false,
    });
    expect(await probe("again")).toMatchObject({ ok: true, dir: join(home, ".claude-again") });
    expect(await probe("claude")).toMatchObject({ ok: true, dir: join(home, ".claude") });
  });

  test("may be a script with a space in its path, with arguments of its own", async () => {
    const script = join(home, "my scripts", "open it");
    await mkdir(join(home, "my scripts"));
    await writeFile(
      script,
      '#!/bin/sh\nwhere=$1; shift\nCLAUDE_CONFIG_DIR="$HOME/$where" exec claude "$@"\n',
    );
    await chmod(script, 0o700);
    expect(await probe(script, [".claude-work"])).toMatchObject({
      ok: true,
      dir: join(home, ".claude-work"),
    });
    expect(await probe("~/my scripts/open it", [".claude-glm"])).toMatchObject({ ok: true });
  });

  test("one that cannot be used is told apart, and runs nothing it was not asked to", async () => {
    expect(await probe("nothere")).toEqual({ ok: false, why: "missing" });
    expect(await probe("deaf")).toEqual({ ok: false, why: "whole" });
    expect(await probe("last")).toEqual({ ok: false, why: "conversation" });
    expect(await probe("sets")).toEqual({ ok: false, why: "settings" });
    expect(await probe("whole")).toEqual({ ok: false, why: "path" });
    expect(await probeCommand(node, env, { command: "late" }, { timeoutMs: 2000 })).toEqual({
      ok: false,
      why: "slow",
    });
    for (const bad of ["glm; touch $HOME/bad", "$(touch $HOME/bad)", "glm --x", "a\nb", "-c", ""])
      expect(await probe(bad)).toEqual({ ok: false, why: "command" });
    await probe("glm", ["; touch $HOME/bad", "$(touch $HOME/bad)", "`touch $HOME/bad`"]);
    expect(await readdir(home)).not.toContain("bad");
    expect(await readdir(join(node, "commands"))).toEqual([]);
  });

  test("Claude Code gets the arguments whole, and only its own output comes back", async () => {
    const glm = envOf("glm", { command: "glm" }, ".claude-glm");
    const args = [
      "-p",
      "",
      "two words",
      'a "b" $HOME `x` *',
      "it's\nhere",
      "--permission-mode",
      "plan",
    ];
    const ran = await exec([glm.program, ...args], { env: glm.env });
    expect(ran.code).toBe(7);
    expect(ran.stderr).toBe("");
    expect(ran.stdout).toBe(
      `dir=${join(home, ".claude-glm")}\nurl=https://api.example.com\n<--model><big>${args.map((a) => `<${a}>`).join("")}\n`,
    );
    const mode = envOf("mode", { command: "mode" }, ".claude");
    expect((await exec([mode.program, "-p", "x"], { env: mode.env })).stdout).toEndWith(
      "\n<--verbose><-p><x>\n",
    );
  });

  test("what is written to it reaches Claude Code, and it ends whole", async () => {
    const work = envOf("work", { command: "work" }, ".claude-work");
    const open = (args: string[]) =>
      Bun.spawn([work.program, ...args], {
        env: work.env,
        detached: true,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
    const said = open(["echo"]);
    said.stdin.write("hello\n");
    await said.stdin.end();
    expect(await new Response(said.stdout).text()).toEndWith("hello\n");
    const waits = open(["wait"]);
    const pidOf = async () => Number(await readFile(join(home, "pid"), "utf8").catch(() => ""));
    await eventually(async () => (await pidOf()) > 0, 20_000);
    const pid = await pidOf();
    process.kill(pid, 0);
    killRun(waits);
    await waits.exited;
    await eventually(async () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  test.skipIf(!Bun.which("tmux"))("in a terminal it has the keyboard and the size", async () => {
    await fakeBin(
      join(home, "bin"),
      "claude",
      `[ -t 0 ] && [ -t 1 ] && printf 'tty %s ' "$(stty size)"; read line; echo "got:$line"; sleep 30`,
    );
    const work = envOf("work", { command: "work" }, ".claude-work");
    const socket = join(home, "tmux");
    const tmux = (...args: string[]) => exec(["tmux", "-S", socket, ...args], { env: work.env });
    try {
      await tmux("-f", "/dev/null", "new-session", "-d", "-x", "90", "-y", "20", work.program);
      const screen = async () => (await tmux("capture-pane", "-p")).stdout;
      await eventually(async () => (await screen()).includes("tty 20 90"), 20_000);
      await tmux("send-keys", "hello", "Enter");
      await eventually(async () => (await screen()).includes("got:hello"), 20_000);
      expect(await screen()).not.toContain("noise");
    } finally {
      await tmux("kill-server");
    }
  });

  test("one that opens another folder than the one tested opens nothing", async () => {
    const moved = envOf("work", { command: "work" }, ".claude-glm");
    const ran = await exec([moved.program, "-p"], { env: moved.env });
    expect(ran.code).toBe(97);
    expect(ran.stdout).toBe("");
    expect(setByCommand(moved.env)).rejects.toThrow("another folder now");
  });

  test("a session is told the address it sets, and of a key only that there is one", async () => {
    const glm = envOf("glm", { command: "glm" }, ".claude-glm");
    expect(await setByCommand(glm.env)).toEqual({
      ANTHROPIC_BASE_URL: "https://api.example.com",
      ANTHROPIC_AUTH_TOKEN: "set",
    });
    expect(await setByCommand(env)).toEqual({});
    for (const file of await readdir(join(node, "commands"), { recursive: true }))
      expect(await readFile(join(node, "commands", file), "utf8").catch(() => "")).not.toContain(
        KEY,
      );
  });

  test("two accounts of one provider run at once, each as itself", async () => {
    const path = join(node, "config.json");
    await changeConfig(path, {
      claudeProfiles: { one: join(home, ".claude-glm"), two: join(home, ".claude-again") },
      claudeCommands: { one: { command: "glm" }, two: { command: "again" } },
    });
    const profiles = new ClaudeProfiles({ path, bin: () => join(home, "bin/claude"), env });
    expect(await profiles.list()).toEqual([
      { cli: "claude", name: "one", loggedIn: true },
      { cli: "claude", name: "two", loggedIn: true },
    ]);
    const said = await Promise.all(
      ["one", "two"].map(async (name) => {
        const login = await profiles.choose([name]);
        const own = login.env as Record<string, string>;
        return (await exec([own[ACCOUNT_VAR] ?? "", "-p"], { env: own })).stdout.split("\n");
      }),
    );
    expect(said.map((lines) => lines.slice(0, 2))).toEqual([
      [`dir=${join(home, ".claude-glm")}`, "url=https://api.example.com"],
      [`dir=${join(home, ".claude-again")}`, "url="],
    ]);
  });
});
