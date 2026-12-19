import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { imageOf, windowsProcesses } from "@devpit/node-core";
import { eventually, FakeCloud } from "../../../../packages/core/test/fake-cloud.ts";

/**
 * The installer as a person goes through it: its windows, and what its last
 * page offers, done for real on a computer it was never installed on.
 */
const setup = process.env.DEVPIT_TEST_SETUP ?? "";
const enabled = process.platform === "win32" && setup !== "";
const app = join(process.env.LOCALAPPDATA ?? "", "Programs", "devpit-agents");
const home = join(homedir(), ".devpit-node");
const USERS = "*S-1-5-32-545";

type Seen = { kind: string; text: string; ticked: string[]; clicked: string };

let dir: string;
let profile: string;
let cloud: FakeCloud;
let env: Record<string, string>;

async function run(...cmd: string[]) {
  const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function install(): Promise<Seen[]> {
  const script = fileURLToPath(new URL("click.ps1", import.meta.url));
  const shell = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script];
  const ran = await run(...shell, "-Setup", setup);
  console.log(ran.out, ran.err);
  expect(ran.code).toBe(0);
  return ran.out
    .split(/\r?\n/)
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Seen);
}

async function clean() {
  const uninstall = join(app, "unins000.exe");
  if (existsSync(uninstall)) await run(uninstall, "/VERYSILENT", "/SUPPRESSMSGBOXES");
  await eventually(async () => !existsSync(app), 60_000);
  await rm(home, { recursive: true, force: true });
}

describe.if(enabled)("the installer's windows", () => {
  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(homedir(), "dpn-setup-")));
    profile = join(dir, "profile");
    await mkdir(profile);
    await writeFile(
      join(profile, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true }),
    );
    cloud = new FakeCloud({
      pairing: {
        token: "setup-node-token-0123456789abcdefghijklmno",
        nodeId: "n1",
        accountId: "a1",
      },
    });
    // With no login of Claude Code, which its last page then offers.
    const { ANTHROPIC_AUTH_TOKEN: _, ANTHROPIC_API_KEY: __, ...own } = process.env;
    env = {
      ...(own as Record<string, string>),
      DEVPIT_NODE_CLOUD: cloud.url,
      CLAUDE_CONFIG_DIR: profile,
      DISABLE_AUTOUPDATER: "1",
    };
    await clean();
  }, 120_000);
  afterAll(async () => {
    await clean().catch(() => {});
    cloud.stop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }, 120_000);

  test("a node that does not start is told with its reason, and its last page offers nothing", async () => {
    expect((await run("icacls.exe", profile, "/grant", `${USERS}:(OI)(CI)M`)).code).toBe(0);
    const seen = await install();
    const told = seen.filter((w) => w.kind === "#32770").map((w) => w.text);
    expect(told.some((text) => text.includes("can be changed by other accounts"))).toBe(true);
    expect(told.filter((text) => /CreateProcess|Unable to execute/i.test(text))).toEqual([]);
    expect(seen.at(-1)).toMatchObject({ clicked: "&Finish", ticked: [] });
    // What mends it is there to be run.
    expect((await run(join(app, "current", "devpit-node.exe"), "--version")).code).toBe(0);
    expect((await run("icacls.exe", profile, "/remove:g", USERS)).code).toBe(0);
  }, 180_000);

  test("started, its last page logs in to Claude Code and connects the computer", async () => {
    let asked = false;
    // Nobody is there to log in: its window is closed, as a person may.
    const closing = setInterval(() => {
      const now = BigInt(Date.now() + 11_644_473_600_000) * 10_000n;
      for (const { pid, name, started } of windowsProcesses())
        if (name.toLowerCase() === "claude.exe" && now - started > 80_000_000n) {
          asked = true;
          process.kill(pid, "SIGKILL");
        }
    }, 1000);
    try {
      const seen = await install();
      const told = seen.filter((w) => w.kind === "#32770").map((w) => w.text);
      expect(told.filter((text) => /did not start|CreateProcess|Unable/i.test(text))).toEqual([]);
      expect(seen.at(-1)?.ticked).toHaveLength(2);
      expect(asked).toBe(true);
      await eventually(async () => existsSync(join(home, "credentials.json")), 30_000);
      await cloud.waitFor("hello", () => true, 30_000);
    } catch (error) {
      console.log(await readFile(join(home, "node.log"), "utf8").catch(String));
      throw error;
    } finally {
      clearInterval(closing);
    }
  }, 240_000);

  test("what keeps the node from being put in use for a moment is waited for", async () => {
    await clean();
    const held = join(app, "current");
    await mkdir(held, { recursive: true });
    await writeFile(join(held, "held.txt"), "x");
    const log = join(dir, "setup.log");
    const installing = run(setup, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", `/LOG=${log}`);
    const tried = async () =>
      (await readFile(log, "utf8").catch(() => "")).includes("The node was not put in use");
    await eventually(tried, 60_000).finally(() => rm(held, { recursive: true, force: true }));
    expect((await installing).code).toBe(0);
    expect(await readFile(log, "utf8")).not.toContain("The node did not start");
    expect((await run(join(held, "devpit-node.exe"), "service", "status")).out).toContain("active");
  }, 180_000);

  test("the program opened by its icon says what to open, and stays to be read", async () => {
    const loose = join(dir, "devpit-node-windows-x64.exe");
    const said = join(dir, "said.txt");
    await Bun.write(loose, Bun.file(join(app, "current", "devpit-node.exe")));
    // With a console of its own, as the desktop gives it.
    const opened = `Start-Process '${loose}' -RedirectStandardOutput '${said}'`;
    // Not through `run`: what is opened would hold its pipes open.
    await Bun.spawn(["powershell.exe", "-NoProfile", "-Command", opened], {
      env,
      stdio: ["ignore", "ignore", "ignore"],
    }).exited;
    await eventually(
      async () => (await readFile(said, "utf8")).includes("devpit-agents-setup.exe"),
      20_000,
    ).catch(async () => console.log("SAID", await readFile(said, "utf8").catch(String)));
    expect(await readFile(said, "utf8")).toContain("devpit-agents-setup.exe");
    const open = windowsProcesses().filter(
      ({ pid }) => imageOf(pid)?.toLowerCase() === loose.toLowerCase(),
    );
    expect(open).toHaveLength(1);
    for (const { pid } of open) process.kill(pid, "SIGKILL");
  }, 60_000);
});
