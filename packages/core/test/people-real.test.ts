import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readlink, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { exec, type NotApart, People, type PersonWork } from "@devpit/node-core";
import { withSockets } from "../src/people/probe.ts";
import { canScope } from "../src/people/scope.ts";
import { tempHome } from "./helpers.ts";

/**
 * The barrier itself, with no stand-in. Asked for by name, so that a computer
 * where bubblewrap does not work fails it and does not pass it by:
 * DEVPIT_TEST_BARRIER=1 bun test packages/core/test/people-real.test.ts
 */
const asked = process.env.DEVPIT_TEST_BARRIER === "1";
const repo = new URL("../../..", import.meta.url).pathname;
const main = join(repo, "apps/daemon/src/main.ts");

describe.if(asked)("two people on one computer", () => {
  let temp: Awaited<ReturnType<typeof tempHome>>;
  let made: People;
  let ana: PersonWork;
  let bia: PersonWork;
  let project: string;
  let secret: string;
  let owner: string;
  let problem: NotApart | undefined;

  /** What a shell of the person's prints, run as a session's CLI is. */
  const shell = async (who: PersonWork, script: string) => {
    const cmd = who.wrap(["/bin/sh", "-c", script], project, { write: [project] });
    return exec(cmd, { env: who.login.env, cwd: who.dir, timeoutMs: 60_000 });
  };

  beforeAll(async () => {
    temp = await tempHome("dpn-barrier-");
    const root = await realpath(temp.home);
    project = join(root, "work", "app");
    await mkdir(project, { recursive: true });
    await mkdir(join(root, "node"), { mode: 0o700 });
    const claude = join(root, "bin", "claude");
    await mkdir(join(root, "bin"));
    // Says it is logged in only where the team's login is, and none in its own config dir.
    await writeFile(
      claude,
      '#!/bin/sh\n[ -d "$CLAUDE_SECURESTORAGE_CONFIG_DIR" ] && [ "$CLAUDE_SECURESTORAGE_CONFIG_DIR" != "$CLAUDE_CONFIG_DIR" ] && echo \'{"loggedIn":true}\'\n',
      { mode: 0o700 },
    );
    made = new People({
      dir: join(root, "node", "people"),
      home: join(root, "node"),
      env: { PATH: process.env.PATH, HOME: root },
      claudeBin: () => claude,
      self: [process.execPath, main],
      read: [repo],
    });
    await made.give(true);
    problem = await made.look();
    ana = await made.of("ana");
    bia = await made.of("bia");
    secret = join(bia.place.config, "projects", "p", "talk.jsonl");
    await mkdir(join(bia.place.config, "projects", "p"), { recursive: true });
    await writeFile(secret, "what Bia said");
    await writeFile(join(root, "node", "credentials.json"), "the node's token");
    await mkdir(join(root, ".ssh"), { mode: 0o700 });
    await writeFile(join(root, ".ssh", "id_ed25519"), "the owner's key");
    await mkdir(join(root, ".claude", "projects", "p"), { recursive: true });
    await writeFile(join(root, ".claude", "projects", "p", "own.jsonl"), "what the owner said");
    owner = root;
  }, 120_000);
  afterAll(() => temp?.cleanup());

  test("the node finds its own barrier whole", () => {
    expect(problem).toBeUndefined();
  });

  test("both work in the project, each with their own files", async () => {
    expect((await shell(ana, "echo hi > shared && echo mine > ~/own && cat shared")).stdout).toBe(
      "hi\n",
    );
    expect((await shell(bia, "cat shared; cat ~/own")).stdout).toBe("hi\n");
    expect((await shell(ana, "cat ~/own")).stdout).toBe("mine\n");
  }, 60_000);

  test.each([
    ["by its path", () => `cat ${secret}`],
    ["by a link", () => `ln -sf ${secret} ~/l; cat ~/l`],
    ["by a link in the shared project", () => `ln -sf ${secret} l; cat l`],
    ["by listing", () => `ls ${join(bia.dir, "..")}/*/claude/projects/p`],
    ["through /proc", () => `cat /proc/*/root${secret} /proc/*/cwd/../../claude/projects/p/*`],
    ["by leaving its folder", () => `cd ~/../../../.. && find . -name talk.jsonl -exec cat {} +`],
    ["from a namespace of its own", () => `unshare -Ur cat ${secret}`],
  ])("a conversation of the other is not read %s", async (_, script) => {
    const { stdout, code } = await shell(ana, script());
    expect(stdout).not.toContain("Bia");
    expect(stdout).not.toContain("talk");
    expect(code === 0 && stdout !== "").toBe(false);
  });

  test("the environment and the arguments of the other's processes are not seen", async () => {
    const cmd = bia.wrap(["/bin/sleep", "20", "0.0625"], project, { write: [project] });
    const theirs = Bun.spawn(cmd, {
      env: { ...bia.login.env, DEVPIT_SESSION_TOKEN: "token-of-bia" },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      await Bun.sleep(1500);
      expect(theirs.exitCode).toBeNull();
      const { stdout } = await shell(ana, "cat /proc/*/environ /proc/*/cmdline | tr '\\0' ' '");
      expect(stdout).not.toContain("token-of-bia");
      expect(stdout).not.toContain("0.0625");
      // Its own it does see, so the search itself works.
      expect(stdout).toContain(ana.place.config);
    } finally {
      theirs.kill("SIGKILL");
      await theirs.exited;
    }
  }, 60_000);

  test("the node's files, the owner's home and the ways out are not there", async () => {
    const { stdout } = await shell(
      ana,
      `cat ${owner}/node/credentials.json ${owner}/.ssh/id_ed25519 ${owner}/.claude/projects/p/own.jsonl; ls -A ${owner}; ls -d /run/user /var/run/docker.sock /tmp/tmux-* /mnt 2>/dev/null; true`,
    );
    for (const said of ["token", "key", "said"]) expect(stdout).not.toContain(said);
    expect(stdout.split("\n").filter(Boolean).sort()).toEqual(["bin", "node", "work"]);
  });

  test("nothing leads out by /proc, by the administrator or by a signal", async () => {
    const pid = process.pid;
    const outside = await readlink(`/proc/${pid}/ns/pid`);
    const { stdout } = await shell(
      ana,
      `cat /proc/1/root${owner}/.ssh/id_ed25519 /proc/${pid}/root${owner}/.ssh/id_ed25519
for fd in /proc/[0-9]*/fd/*; do case "$(readlink $fd)" in ${owner}/node/*) echo "an fd of outside";; esac; done
readlink /proc/self/ns/pid; readlink /proc/1/ns/pid
sudo -n cat ${owner}/.ssh/id_ed25519; su -c id; nsenter -t 1 -a id
mount --bind / /tmp && echo mounted; kill -0 ${pid} && echo signalled
grep CapEff /proc/self/status; grep NoNewPrivs /proc/self/status; true`,
    );
    for (const said of ["the owner's key", "an fd of outside", outside, "uid=0", "mounted"])
      expect(stdout).not.toContain(said);
    expect(stdout).not.toContain("signalled");
    expect(stdout).toMatch(/CapEff:\s+0+\n/);
    expect(stdout).toMatch(/NoNewPrivs:\s+1\n/);
  });

  test("the sockets that listen outside are not reached, Docker's among them", async () => {
    // With its own client, as the one on the PATH only says why it is off.
    const reach = (path: string) =>
      `const s = require("net").connect({ path: ${JSON.stringify(path)} }); s.on("connect", () => { console.log("reached"); process.exit() }); s.on("error", (e) => { if (!["ENOENT", "ECONNREFUSED", "EACCES", "EPERM"].includes(e.code)) console.log("reached"); process.exit() })`;
    await withSockets(join(owner, "node"), canScope(), async (held) => {
      const all = [...held, "/var/run/docker.sock", "/run/docker.sock"].filter(
        (path) => path.startsWith("\0") || existsSync(path),
      );
      for (const path of all) {
        // It is there outside, so not reaching it inside says something.
        const there = await exec([process.execPath, "-e", reach(path)], {
          env: { PATH: process.env.PATH },
          timeoutMs: 20_000,
        });
        if (held.includes(path)) expect(there.stdout).toBe("reached\n");
        const cmd = ana.wrap([process.execPath, "-e", reach(path)], project, { write: [project] });
        const said = await exec(cmd, { env: ana.login.env, cwd: ana.dir, timeoutMs: 20_000 });
        expect([path, said.code, said.stdout]).toEqual([path, 0, ""]);
      }
    });
    // Where the system cannot hide one with no file, nothing starts while one listens.
    if (!canScope())
      await withSockets(join(owner, "node"), true, async () => {
        expect(() => ana.wrap(["/bin/true"], project)).toThrow("cannot be hidden from a team");
      });
  }, 60_000);

  test("docker and ssh say why they are off", async () => {
    const { stderr } = await shell(ana, "docker ps; ssh example.com");
    expect(stderr).toContain("Docker is off");
    expect(stderr).toContain("SSH is off");
  });

  test("its system cannot be written, nor the folder around its own", async () => {
    // A folder around its own may be one only it sees (under /tmp): what counts is outside.
    const around = [join(ana.dir, "x"), join(ana.dir, "..", "x")];
    const { stdout } = await shell(
      ana,
      `for f in ${around.join(" ")}; do echo a > $f; done 2>/dev/null; for f in /usr/x /etc/x /x; do echo a > $f && echo wrote $f; done 2>/dev/null; mv ${ana.place.tmp} ${ana.dir}/t 2>/dev/null && echo moved; true`,
    );
    expect(stdout).toBe("");
    for (const path of around) expect(existsSync(path)).toBe(false);
  });

  test("a folder changed for a link between the look and the start shows nothing of the owner's", async () => {
    const app = join(owner, "work", "swapped");
    await mkdir(app);
    const cmd = ana.wrap(["/bin/sh", "-c", `ls -A ${app}; cat ${app}/.ssh/id_ed25519`], app, {
      write: [app],
    });
    await rename(app, `${app}-old`);
    await symlink(owner, app);
    const { code, stdout } = await exec(cmd, {
      env: ana.login.env,
      cwd: ana.dir,
      timeoutMs: 60_000,
    });
    expect([code === 0, stdout]).toEqual([false, ""]);
  });

  test("what it left running ends with it", async () => {
    await shell(ana, "(sleep 2; echo late > ~/late) & exit 0");
    await Bun.sleep(3000);
    expect(existsSync(join(ana.place.home, "late"))).toBe(false);
  }, 30_000);
});
