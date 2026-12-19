import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { eventually, FakeCloud } from "../../../packages/core/test/fake-cloud.ts";
import pkg from "../package.json" with { type: "json" };
import { RELEASE, ROLLOUT } from "../src/signature.ts";
import { fakeClaudeE2e } from "./fake-claude-e2e.ts";
import { newKey, sign } from "./sign.ts";

/**
 * A real Mac, from the installer to an update that fails: install, pair, open a
 * session, kill the node, log in again, update by itself and go back. launchd,
 * tmux and the installer are real; Claude Code and the cloud are faked. It
 * installs in this account's own home, so only where that is thrown away after:
 * `DEVPIT_TEST_LAUNCHD=1`.
 */
const enabled = process.env.DEVPIT_TEST_LAUNCHD === "1" && process.platform === "darwin";
const NEXT = "99.0.0";
const DEAF = "99.0.3";
const root = new URL("../../../", import.meta.url).pathname;
const target = `darwin-${process.arch}`;
const label = "app.devpit.agents-node";
const agent = `gui/${process.getuid?.()}/${label}`;
const plist = join(homedir(), "Library/LaunchAgents", `${label}.plist`);
const installed = join(homedir(), ".local/share/devpit-node");
const node = join(homedir(), ".local/bin/devpit-node");

let dir: string;
let key: string;
let cloud: FakeCloud;
let env: Record<string, string>;

async function run(...cmd: string[]) {
  const proc = Bun.spawn(cmd, { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: out + err };
}

const inUse = async () => (await run(node, "--version")).out.trim();
const pid = async () => /^\tpid = (\d+)$/m.exec((await run("launchctl", "print", agent)).out)?.[1];
const tmuxPid = async () => (await run("pgrep", "-x", "tmux")).out.trim();
const hellos = () => cloud.received.filter((r) => r.message.type === "hello").length;
const idle = () =>
  cloud.received.filter(
    ({ message: m }) => m.type === "session.state" && m.sessionId === "s1" && m.state === "idle",
  ).length;
const log = async () =>
  (
    await Bun.file(join(installed, "updates.log"))
      .text()
      .catch(() => "")
  ).trim();

/** The session is the node's still: it takes a message and comes back to its prompt. */
async function answers() {
  const before = idle();
  cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "there?" });
  await eventually(async () => idle() > before, 30_000, 200);
}

let serial = 1;
async function letOut(folder: string, version: string) {
  for (const file of await readdir(join(dir, folder)))
    await copyFile(join(dir, folder, file), join(dir, "out", file));
  const text = `${JSON.stringify({ version, percent: 100, serial: serial++ })}\n`;
  await writeFile(join(dir, "out", "ROLLOUT"), text + sign(key, ROLLOUT, text));
}

beforeAll(async () => {
  if (!enabled) return;
  dir = await mkdtemp(join(tmpdir(), "devpit-launchd-real-"));
  const made = await newKey(dir);
  key = made.file;
  const release = async (out: string, ...version: string[]) => {
    const script = ["apps/daemon/scripts/release.ts", "--targets", target, "--out", join(dir, out)];
    const proc = Bun.spawn(
      [process.execPath, ...script, "--sign", key, "--keys", made.key, ...version],
      { cwd: root, stdout: "ignore", stderr: "inherit" },
    );
    if (await proc.exited) throw new Error(`could not build ${out}`);
  };
  await Promise.all([release("first"), release("next", "--version", NEXT)]);
  // One that stays up and never connects.
  await mkdir(join(dir, "deaf"));
  await mkdir(join(dir, "out"));
  const deaf = `#!/bin/sh\n[ "$1" = --version ] && echo ${DEAF} && exit 0\ncase "$*" in *run*) exec sleep 100000 ;; esac\nexit 1\n`;
  const files = { [`devpit-node-${target}`]: deaf, VERSION: `${DEAF}\n` };
  let sums = "";
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(dir, "deaf", name), text);
    sums += `${new Bun.CryptoHasher("sha256").update(text).digest("hex")}  ${name}\n`;
  }
  await writeFile(join(dir, "deaf", "SHA256SUMS"), sums);
  await writeFile(join(dir, "deaf", "SHA256SUMS.sig"), sign(key, RELEASE, sums));
  await fakeClaudeE2e(join(dir, "bin"));
  cloud = new FakeCloud({ pairing: { token: "t".repeat(43), nodeId: "n1", accountId: "acc1" } });
  env = { ...(process.env as Record<string, string>) };
  env.PATH = `${join(dir, "bin")}:${env.PATH}`;
}, 300_000);

afterAll(async () => {
  if (!enabled) return;
  await run("launchctl", "bootout", agent);
  const said = await Bun.file(join(homedir(), "Library/Logs/devpit-node.log"))
    .text()
    .catch(() => "no log");
  console.log(`${await log()}\n${said.split("\n").slice(-60).join("\n")}`);
  cloud?.stop();
  await rm(dir, { recursive: true, force: true });
});

describe.if(enabled)("a Mac", () => {
  test("the installer brings the program for its chip, and launchd runs it", async () => {
    const r = await run("sh", join(dir, "first/install.sh"), "--from", join(dir, "first"));
    expect(r.out).toContain("It starts when you log in to this Mac.");
    expect(r.code).toBe(0);
    expect(await inUse()).toBe(pkg.version);
    expect((await run(node, "service", "status")).out).toContain("active, restarted 0 times");
  }, 60_000);

  test("it pairs, connects and opens a session", async () => {
    const http = cloud.url.replace("ws:", "http:").replace(/\/node$/, "");
    const paired = await run(node, "pair", "--code", "--cloud", http, "--name", "mac");
    expect(paired.out).toContain("Paired as node n1");
    await cloud.waitFor("hello", () => true, 30_000);
    const work = join(dir, "work");
    await mkdir(work);
    expect((await run(node, "folders", "add", work)).code).toBe(0);
    // The running node has read it once it tells the cloud.
    await cloud.waitFor("settings.state", (m) => JSON.stringify(m).includes("/work"), 10_000);
    const doctor = await run(node, "doctor");
    expect(doctor.out).not.toContain("FAIL");
    cloud.send({
      v: 1,
      type: "session.start",
      sessionId: "s1",
      agentId: "dev1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      purpose: "task",
      brief: "Say hello",
      priority: "operator",
      mcp: { servers: [], loadCliServers: false },
    });
    await eventually(async () => idle() > 0, 30_000, 200);
  }, 90_000);

  test("the session outlives a node that dies, and one that is started at the next log in", async () => {
    const tmux = await tmuxPid();
    expect(tmux).not.toBe("");
    for (const end of [
      async () => void (await run("kill", "-9", (await pid()) ?? "")),
      async () => {
        await run("launchctl", "bootout", agent);
        await eventually(async () => (await pid()) === undefined, 60_000, 200);
        const domain = agent.slice(0, agent.lastIndexOf("/"));
        // As launchd does for each agent of the account when it logs in.
        await eventually(
          async () => (await run("launchctl", "bootstrap", domain, plist)).code === 0,
          20_000,
          500,
        );
      },
    ]) {
      const before = hellos();
      await end();
      await eventually(async () => hellos() > before, 60_000, 200);
      expect(await tmuxPid()).toBe(tmux);
      await answers();
    }
  }, 240_000);

  test("it updates itself while idle, and undoes one that does not connect", async () => {
    await letOut("next", NEXT);
    const text = await Bun.file(plist).text();
    const from = `<key>DEVPIT_NODE_UPDATE_FROM</key><string>${join(dir, "out")}</string>`;
    const at = "<key>EnvironmentVariables</key>\n  <dict>";
    expect(text).toContain(at);
    await writeFile(plist, text.replace(at, `${at}\n${from}`));
    await run("launchctl", "bootout", agent);
    await eventually(async () => (await pid()) === undefined, 60_000, 200);
    await eventually(
      async () =>
        (await run("launchctl", "bootstrap", agent.slice(0, agent.lastIndexOf("/")), plist))
          .code === 0,
      20_000,
      500,
    );
    const tmux = await tmuxPid();
    await eventually(async () => (await log()).endsWith("by itself: done"), 180_000, 1000);
    expect(await inUse()).toBe(NEXT);
    expect(await tmuxPid()).toBe(tmux);
    await answers();
    await letOut("deaf", DEAF);
    // A new start looks again at once.
    await run("launchctl", "kill", "SIGTERM", agent);
    await eventually(
      async () => (await log()).split("\n").at(-1)?.includes(DEAF) ?? false,
      300_000,
      1000,
    );
    expect((await log()).split("\n").at(-1)).toContain("by itself: undone");
    expect(await inUse()).toBe(NEXT);
    await eventually(
      async () =>
        cloud.received.some(
          ({ message: m }) =>
            m.type === "settings.state" &&
            m.settings.checks?.some((c) => c.id === "update" && c.detail?.startsWith(DEAF)),
        ),
      60_000,
      500,
    );
  }, 720_000);

  test("uninstalled, launchd knows it no more", async () => {
    expect((await run(node, "service", "uninstall")).code).toBe(0);
    expect((await run("launchctl", "print", agent)).code).not.toBe(0);
    expect(await Bun.file(plist).exists()).toBe(false);
  }, 90_000);
});
