import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { reportedChecks } from "../src/commands/doctor.ts";
import { restartService, serviceFile, serviceState } from "../src/commands/service.ts";
import { type CommandContext, createContext } from "../src/context.ts";
import { launchAgent, parseAgent, trimLog } from "../src/launchd.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;
const gui = `gui/${process.getuid?.()}`;
const label = "app.devpit.agents-node";

let dir: string;
let home: string;
let calls: string;
let plist: string;
let env: Record<string, string>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-launchd-"));
  home = join(dir, "node <&> home");
  calls = join(dir, "calls");
  plist = join(dir, "Library/LaunchAgents", `${label}.plist`);
  env = {
    HOME: dir,
    DEVPIT_NODE_HOME: home,
    DEVPIT_NODE_PLATFORM: "darwin",
    PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
  };
  // launchd, as far as the node asks it: loaded or not, and how many times it was started.
  await fakeBin(
    join(dir, "bin"),
    "launchctl",
    `echo "$@" >> ${calls}
runs=$(cat ${dir}/runs 2>/dev/null || echo 0)
case "$1" in
  print) [ -e ${dir}/loaded ] || exit 113; printf '%s = {\\n\\tstate = running\\n\\truns = %s\\n\\tlast exit code = 0\\n\\tspawn = {\\n\\t\\tstate = other\\n\\t}\\n}\\n' "$2" "$runs" ;;
  print-disabled) printf 'disabled services = {\\n\\t"${label}" => %s\\n}\\n' "$(cat ${dir}/turned 2>/dev/null || echo enabled)" ;;
  enable | disable) echo "$1d" > ${dir}/turned ;;
  bootstrap) [ "$(cat ${dir}/turned)" = enabled ] || exit 5; touch ${dir}/loaded; echo $((runs + 1)) > ${dir}/runs ;;
  bootout) rm -f ${dir}/loaded ;;
  kill | kickstart) echo $((runs + 1)) > ${dir}/runs ;;
esac`,
  );
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function cli(...args: string[]) {
  const proc = Bun.spawnSync([process.execPath, main, ...args], { env });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}
const asked = async () => (await readFile(calls, "utf8")).trim().split("\n");
const context = (): Promise<CommandContext> =>
  createContext(
    env,
    () => {},
    () => {},
  );

test("what a Mac is told to run is a Mac's: no apt-get, no systemctl, and the node where it is", async () => {
  // Found here, and still not a Mac's.
  await fakeBin(join(dir, "bin"), "apt-get", "exit 0");
  env.PATH = join(dir, "bin");
  const fixes = async () =>
    Object.fromEntries((await reportedChecks(await context())).map((c) => [c.id, c.fix]));
  expect(await fixes()).toEqual({
    git: "brew install git",
    service: "devpit-node service install",
  });
  await mkdir(join(dir, ".local/bin"), { recursive: true });
  await writeFile(join(dir, ".local/bin/devpit-node"), "");
  expect((await fixes()).service).toBe("~/.local/bin/devpit-node service install");
  env.PATH = `${join(dir, "bin")}:/usr/bin:/bin`;
  expect(cli("service", "install").code).toBe(0);
  await rm(join(dir, "loaded"));
  // The web parts the command from the log by these very words.
  expect((await fixes()).service).toBe(
    `~/.local/bin/devpit-node service install; its log: ${join(dir, "Library/Logs/devpit-node.log")}`,
  );
});

test("on a Mac the service is a login agent of the account, started again whatever ends it", async () => {
  const r = cli("service", "install");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  expect(r.out).toContain("starts when you log in");
  expect(await asked()).toEqual([
    `print ${gui}/${label}`,
    `enable ${gui}/${label}`,
    `bootstrap ${gui} ${plist}`,
  ]);
  const text = await readFile(plist, "utf8");
  for (const key of ["RunAtLoad", "KeepAlive", "AbandonProcessGroup"])
    expect(text).toMatch(new RegExp(`<key>${key}</key>\\s*<true/>`));
  expect(text).toContain(`<string>${main}</string>\n    <string>--env</string>`);
  expect(text).toContain("<string>run</string>\n    <string>--service</string>");
  expect(text).toContain("node &lt;&amp;&gt; home</string>");
  // Homebrew may come after the node.
  expect(text).toContain("/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin</string>");
  expect((await stat(join(dir, "Library/Logs/devpit-node.log"))).mode & 0o777).toBe(0o600);
  const status = cli("service", "status");
  expect(status.out).toContain(`${label} (user)`);
  expect(status.out).toContain("active, restarted 0 times");
  expect(status.out).toMatch(/At log in: +yes/);
  expect(status.code).toBe(0);
});

test("installed again it is let go of first, and uninstalled nothing of it stays", async () => {
  cli("service", "install");
  await rm(calls);
  expect(cli("service", "install").code).toBe(0);
  expect((await asked()).filter((c) => !c.startsWith("print"))).toEqual([
    `bootout ${gui}/${label}`,
    `enable ${gui}/${label}`,
    `bootstrap ${gui} ${plist}`,
  ]);
  expect(cli("--env", "dev", "service", "status").out).toContain(`not installed (${label}.dev)`);
  expect(cli("service", "uninstall").code).toBe(0);
  expect(existsSync(plist)).toBe(false);
  expect(existsSync(join(dir, "loaded"))).toBe(false);
  expect(cli("service", "status").code).toBe(1);
});

test("an update finds whose service it is, and a restart is over once it started anew", async () => {
  cli("service", "install");
  const ctx = await context();
  const state = await serviceState(ctx, "prod");
  if (!state) throw new Error("no service");
  expect(state).toMatchObject({ scope: "user", active: "active", atBoot: true, restarts: 0 });
  // Its home has what XML writes another way.
  expect(await serviceFile(ctx, state, "prod")).toEqual({ binary: process.execPath, home });
  expect(await restartService(ctx, state, "prod")).toBe(true);
  // Asked to end as a stop does, never killed outright.
  expect(await asked()).toContain(`kill SIGTERM ${gui}/${label}`);
  expect((await serviceState(ctx, "prod"))?.restarts).toBe(1);
});

test("as a system service, or with a control character in it, it is refused", async () => {
  expect(cli("service", "install", "--system").err).toContain("without sudo");
  env.DEVPIT_NODE_HOME = `${home}\nx`;
  expect(cli("service", "install").err).toContain("control characters");
  expect(existsSync(plist)).toBe(false);
});

test("abuse case: a value cannot close its own element", () => {
  const text = launchAgent(
    ["/x", "</string><key>Evil</key>"],
    { PATH: "a&b" },
    { which: "prod", log: "/l" },
  );
  expect(text).not.toContain("<key>Evil</key>");
  expect(text).toContain("a&amp;b");
});

test("what launchd says is read from the agent's own lines", () => {
  expect(
    parseAgent("x = {\n\tstate = spawn scheduled\n\truns = 7\n\tlast exit code = 1\n}"),
  ).toEqual({ active: "activating", runs: 7, lastExit: "1" });
  expect(parseAgent("")).toEqual({ active: "unknown", runs: 0 });
});

test("a log is emptied at a start only once it is large", async () => {
  const log = join(dir, "log");
  await writeFile(log, "kept\n");
  await trimLog(log);
  expect(await readFile(log, "utf8")).toBe("kept\n");
  await writeFile(log, Buffer.alloc(21 * 1024 * 1024));
  await trimLog(log);
  expect((await stat(log)).size).toBe(0);
  await trimLog(join(dir, "none"));
});

test("turned off, a log in does not start it; it can be stopped and started, and stays turned off", async () => {
  const state = async () => await serviceState(await context(), "prod");
  expect(cli("service", "install").code).toBe(0);
  expect(await state()).toMatchObject({ active: "active", autostart: true });
  expect(cli("config", "set", "autostart", "off").code).toBe(0);
  expect(await state()).toMatchObject({ active: "active", autostart: false, atBoot: false });
  expect(cli("service", "stop").code).toBe(0);
  expect(await state()).toMatchObject({ active: "inactive", autostart: false });
  // launchd loads nothing that is turned off.
  expect(cli("service", "start").code).toBe(0);
  expect(await state()).toMatchObject({ active: "active", autostart: false });
  // Installed again, as the installer does.
  const again = cli("service", "install");
  expect(again.code).toBe(0);
  expect(again.out).toContain("does not start by itself");
  expect(await state()).toMatchObject({ active: "active", autostart: false });
  expect(cli("config", "set", "autostart", "on").code).toBe(0);
  expect(await state()).toMatchObject({ autostart: true });
});
