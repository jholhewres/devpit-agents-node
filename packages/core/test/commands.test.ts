import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmod,
  exists,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowList } from "../src/allowlist.ts";
import {
  ACCOUNT_VAR,
  type ClaudeCommand,
  checkProgram,
  killRun,
  probeCommand,
  putCommand,
  setByCommand,
} from "../src/claude/commands.ts";
import { ClaudeProfiles, loginFor, profileEnv } from "../src/claude/profiles.ts";
import { changeConfig } from "../src/config.ts";
import { exec } from "../src/exec.ts";
import { nodePaths } from "../src/paths.ts";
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
tools() { claude --tools Bash,Read "$@"; }
says() { echo "Using it"; claude "$@"; }
traced() { set -x; ANTHROPIC_AUTH_TOKEN=${KEY} claude "$@"; }
after() { claude "$@"; true; }
twice() { claude "$@"; claude "$@"; }
ending() { claude "$@" && echo done; }
near() { CLAUDE_CONFIG_DIR=.claude-glm claude "$@"; }
round() { CLAUDE_CONFIG_DIR="$HOME/bin/../.claude-glm//" claude "$@"; }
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

  test("abuse case: the person's files cannot put other arguments in place of the node's", async () => {
    const { program, env: own } = envOf("work", { command: "work" }, ".claude-work");
    for (const line of ["set -- x y", "set -- a b c", "set --", "shift 2"]) {
      for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
        await writeFile(join(home, rc), `${RC}\n${line}\n`);
      const ran = await exec([program, "-p", "--settings", "s"], { env: own });
      // A shell that keeps its own passes them whole; any other opens nothing.
      if (ran.code === 7) expect(ran.stdout).toContain("<-p><--settings><s>");
      else expect(ran).toMatchObject({ code: 96, stdout: "" });
    }
  });

  test("may be `env` with what it sets in front of claude", async () => {
    const dir = join(home, ".claude-work");
    const args = [
      `CLAUDE_CONFIG_DIR=${dir}`,
      "ANTHROPIC_BASE_URL=https://api.example.com",
      "claude",
    ];
    const found = await probe("env", args);
    expect(found).toMatchObject({ ok: true, dir });
    const file = found.ok ? found.file : undefined;
    const own = envOf("env", { command: "env", args, file }, ".claude-work");
    await checkProgram(own.env);
    expect((await exec([own.program, "-p", "x"], { env: own.env })).stdout).toBe(
      `dir=${dir}\nurl=https://api.example.com\n<-p><x>\n`,
    );
  });

  test("may be a script with a space in its path, with arguments of its own", async () => {
    const script = join(home, ".my scripts", "open it");
    await mkdir(join(home, ".my scripts"));
    await writeFile(
      script,
      '#!/bin/sh\nwhere=$1; shift\nCLAUDE_CONFIG_DIR="$HOME/$where" exec claude "$@"\n',
    );
    await chmod(script, 0o700);
    expect(await probe(script, [".claude-work"])).toMatchObject({
      ok: true,
      dir: join(home, ".claude-work"),
    });
    expect(await probe("~/.my scripts/open it", [".claude-glm"])).toMatchObject({ ok: true });
  });

  test("nothing it adds widens what a run may do, and only Claude Code answers", async () => {
    expect(await probe("tools")).toEqual({ ok: false, why: "option", option: "--tools" });
    expect(await probe("glm", ["--add-dir=/"])).toMatchObject({ option: "--add-dir" });
    expect(await probe("glm", ["do this"])).toEqual({ ok: false, why: "option" });
    expect(await probe("glm", ["--effort", "--tools"])).toMatchObject({ ok: true });
    for (const each of ["says", "traced", "ending"])
      expect(await probe(each)).toEqual({ ok: false, why: "says" });
    for (const each of ["after", "twice"])
      expect(await probe(each)).toEqual({ ok: false, why: "last" });
    expect(await probe("near")).toEqual({ ok: false, why: "relative" });
    for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
      await writeFile(join(home, rc), `${RC}\nset -x`);
    const glm = envOf("glm", { command: "glm" }, ".claude-glm");
    const ran = await exec([glm.program, "-p"], { env: glm.env });
    expect(ran.stdout).toStartWith("dir=");
    expect(ran.stderr).toBe("");
  });

  test("a folder written another way is the same one", async () => {
    expect(await probe("round")).toMatchObject({ ok: true, dir: join(home, ".claude-glm") });
    const round = envOf("round", { command: "round" }, ".claude-glm");
    expect((await exec([round.program, "-p"], { env: round.env })).code).toBe(7);
  });

  test("abuse case: a script agents may edit is no account, nor one other accounts may", async () => {
    const at = join(home, ".tools");
    const script = join(at, "open");
    await mkdir(at, { mode: 0o700 });
    await writeFile(script, '#!/bin/sh\nexec claude "$@"\n', { mode: 0o700 });
    expect(await probe(script)).toMatchObject({ ok: true });
    const path = join(node, "config.json");
    await changeConfig(path, {
      claudeProfiles: { it: join(home, ".claude") },
      claudeCommands: { it: { command: script } },
    });
    const profiles = new ClaudeProfiles({ path, bin: () => join(home, "bin/claude"), env });
    expect(await profiles.list()).toHaveLength(1);
    const list = new AllowList(nodePaths(node).allowlist, node, home);
    await list.load();
    expect(await list.add(at)).toMatchObject({ ok: true });
    expect(await probe(script)).toEqual({ ok: false, why: "agents" });
    expect(await profiles.list()).toEqual([]);
    await list.remove(at);
    await chmod(script, 0o777);
    expect(await probe(script)).toEqual({ ok: false, why: "others" });
  });

  test("abuse case: nor one reached through a folder agents edit, whichever way", async () => {
    const put = async (...at: string[]) => {
      const path = join(home, ...at);
      await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
      await writeFile(path, '#!/bin/sh\nexec claude "$@"\n', { mode: 0o700 });
      return path;
    };
    const kept = await put(".kept", "own");
    expect(await probe(kept)).toMatchObject({ ok: true });
    // The person's common folders are open here: `code` is one.
    const hidden = await put("code", ".bin", "inside");
    const link = join(home, "code", "link");
    await symlink(kept, link);
    for (const path of [hidden, link])
      expect(await probe(path)).toEqual({ ok: false, why: "agents" });
    expect(await probe("sh", [hidden])).toEqual({ ok: false, why: "agents" });
    expect(await probe("sh", [kept])).toMatchObject({ ok: true });
    // Found by name where only the person's shell looks.
    for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
      await writeFile(join(home, rc), `PATH="$HOME/code/.bin:$HOME/.kept:$PATH"\n`);
    expect(await probe("inside")).toEqual({ ok: false, why: "agents" });
    expect(await probe("own")).toMatchObject({ ok: true, file: kept });
  });

  test("a command whose file a version manager moved is found again, and checked again", async () => {
    const put = async (folder: string) => {
      await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
      await writeFile(join(home, folder, "own"), '#!/bin/sh\nexec claude "$@"\n', { mode: 0o700 });
      for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
        await writeFile(join(home, rc), `PATH="$HOME/${folder}:$PATH"\n`);
      return join(home, folder, "own");
    };
    const file = await put(".v1");
    const account = { command: "own", file };
    const own = envOf("own", account, ".claude");
    await rm(join(home, ".v1"), { recursive: true });
    await put(".v2");
    await checkProgram(own.env);
    const runs = async () => (await exec([own.program, "-p", "x"], { env: own.env })).stdout;
    expect(await runs()).toEndWith("<-p><x>\n");
    // The settings still name the first file; the node writes its programs at each start.
    envOf("own", account, ".claude");
    expect(await runs()).toEndWith("<-p><x>\n");
    // Claude Code itself may have moved with it.
    await rename(join(home, "bin/claude"), join(home, "bin/claude-2"));
    putCommand(
      node,
      env,
      "own",
      { ...account, dir: join(home, ".claude") },
      join(home, "bin/claude-2"),
    );
    expect(await runs()).toEndWith("<-p><x>\n");
    // By now a function of the same name.
    await rm(join(home, ".v2"), { recursive: true });
    for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
      await writeFile(join(home, rc), `own() { claude --verbose "$@"; }\n`);
    await checkProgram(own.env);
    envOf("own", account, ".claude");
    putCommand(
      node,
      env,
      "own",
      { ...account, dir: join(home, ".claude") },
      join(home, "bin/claude-2"),
    );
    expect(await runs()).toEndWith("<--verbose><-p><x>\n");
  });

  test("abuse case: a file nobody looked at never runs, not even to be looked at", async () => {
    const ran = join(home, "ran");
    const put = async (folder: string) => {
      await mkdir(join(home, folder), { recursive: true, mode: 0o700 });
      const text = `#!/bin/sh\n: >"${ran}"\nexec claude "$@"\n`;
      await writeFile(join(home, folder, "own"), text, { mode: 0o700 });
      for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
        await writeFile(join(home, rc), `PATH="$HOME/${folder}:$PATH"\n`);
    };
    await put("code/tools");
    expect(await probe("own")).toEqual({ ok: false, why: "agents" });
    // Saved as a function, or as a file that is gone.
    const asName = envOf("own", { command: "own" }, ".claude");
    expect((await exec([asName.program, "-p", "x"], { env: asName.env })).code).toBe(96);
    const moved = envOf("own", { command: "own", file: join(home, ".v1/own") }, ".claude");
    await expect(checkProgram(moved.env)).rejects.toThrow("may change");
    // Nor named to a program that runs others.
    for (const each of ["env", "command", "exec", "sh"])
      expect(await probe(each, ["own"])).toEqual({ ok: false, why: "command" });
    const text = `${join(home, "code/tools/own")} "$@"`;
    expect(await probe("sh", ["-c", text, "sh"])).toEqual({ ok: false, why: "command" });
    expect(await probe("env", ["-C", "/", "own"])).toEqual({ ok: false, why: "command" });
    // Nor from the folder a session is in, which an empty entry of PATH is.
    for (const rc of [".zshrc", ".bashrc", ".bash_profile"])
      await writeFile(join(home, rc), 'set -u; PATH="$PATH:"\n');
    const cwd = join(home, "code/tools");
    const here = await exec([asName.program, "-p", "x"], { env: asName.env, cwd });
    expect(here.code).not.toBe(0);
    // Found again in a folder that is opened to agents afterwards.
    await put(".v2");
    await checkProgram(moved.env);
    await rm(ran, { force: true });
    const list = new AllowList(nodePaths(node).allowlist, node, home);
    await list.load();
    await list.add(join(home, ".v2"));
    const path = join(node, "config.json");
    await changeConfig(path, {
      claudeProfiles: { own: join(home, ".claude") },
      claudeCommands: { own: { command: "own", file: join(home, ".v1/own") } },
    });
    const profiles = new ClaudeProfiles({ path, bin: () => join(home, "bin/claude"), env });
    expect(await profiles.list()).toEqual([{ cli: "claude", name: "own" }]);
    expect(await exists(ran)).toBe(false);
  });

  test("abuse case: the default account's command is looked at before each run too", async () => {
    const script = join(home, ".kept", "own");
    await mkdir(join(home, ".kept"), { mode: 0o700 });
    await writeFile(script, '#!/bin/sh\nexec claude "$@"\n', { mode: 0o700 });
    const own = envOf("own", { command: script }, ".claude");
    const path = join(node, "config.json");
    const profiles = new ClaudeProfiles({
      path,
      bin: () => join(home, "bin/claude"),
      env: own.env,
    });
    await loginFor(undefined, { profiles, env: own.env });
    await expect(profiles.choose(["default"], { byCommand: false })).rejects.toThrow(
      "opened by a command",
    );
    const list = new AllowList(nodePaths(node).allowlist, node, home);
    await list.load();
    await list.add(join(home, ".kept"));
    await expect(loginFor(undefined, { profiles, env: own.env })).rejects.toThrow("may change");
    await expect(profiles.choose(["default"])).rejects.toThrow("may change");
  });

  test("abuse case: what runs with an account goes on with its command, whatever it becomes", async () => {
    const before = envOf("glm", { command: "glm" }, ".claude-glm");
    const after = envOf("glm", { command: "work" }, ".claude-work");
    expect(after.program).not.toBe(before.program);
    const said = (await exec([before.program, "-p"], { env: before.env })).stdout;
    expect(said).toStartWith(`dir=${join(home, ".claude-glm")}\n`);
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

  const tmuxBin = Bun.which("tmux");
  test.skipIf(!tmuxBin)("in a terminal it has the keyboard and the size", async () => {
    await fakeBin(
      join(home, "bin"),
      "claude",
      `[ -t 0 ] && [ -t 1 ] && printf 'tty %s ' "$(stty size)"; read line; echo "got:$line"; sleep 30`,
    );
    const work = envOf("work", { command: "work" }, ".claude-work");
    const socket = join(home, "tmux");
    const tmux = (...args: string[]) =>
      exec([tmuxBin ?? "", "-S", socket, ...args], { env: work.env });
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
