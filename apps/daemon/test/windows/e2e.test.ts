import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectClaude, gitBash, imageOf, windowsProcesses } from "@devpit/node-core";
import { DEVPIT_MCP_NAME, MEMORY_CLOUD, type NodeToCloud } from "@devpit/protocol";
import { FakeAnthropic } from "../../../../packages/core/test/fake-anthropic.ts";
import { eventually, FakeCloud } from "../../../../packages/core/test/fake-cloud.ts";

/**
 * The node as a person has it on a real Windows: put there by its installer,
 * running as their service, with the real Claude Code. Only the cloud and the
 * model are faked, so no account is logged in. `DEVPIT_TEST_SETUP` is the
 * installer; it is installed, updated and uninstalled for real.
 */
const setup = process.env.DEVPIT_TEST_SETUP ?? "";
const enabled = process.platform === "win32" && setup !== "";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const TOKEN = "e2e-node-token-0123456789abcdefghijklmnopq";
const NEWER = "99.0.0";
const app = join(process.env.LOCALAPPDATA ?? "", "Programs", "devpit-agents");
const binary = join(app, "current", "devpit-node.exe");
const home = join(homedir(), ".devpit-node");
const RUN = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";

let dir: string;
let work: string;
let cloud: FakeCloud;
let model: FakeAnthropic;
let env: Record<string, string>;
/** Prompts that came again after their answer, counted before anything is checked: told in the job's summary. */
const cameAgain: string[] = [];

const slashed = (path: string) => path.replaceAll("\\", "/");

async function start(cmd: string[]) {
  const proc = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}
const cli = (...args: string[]) => start([binary, ...args]);
const logon = () => start(["reg.exe", "query", RUN, "/v", "devpit Agents"]);

const processesOfNode = () =>
  windowsProcesses().filter((p) =>
    imageOf(p.pid)?.toLowerCase().startsWith(`${app.toLowerCase()}\\`),
  );

type Service = { supervisor: { pid: number }; node?: { pid: number } };
const service = async () =>
  JSON.parse(await readFile(join(home, "service-state.json"), "utf8")) as Service;

/** Messages of a type that came after `from`. */
const since = <T extends NodeToCloud["type"]>(from: number, type: T) =>
  cloud.received
    .slice(from)
    .map((r) => r.message)
    .filter((m): m is Extract<NodeToCloud, { type: T }> => m.type === type);

const idle = (from = 0, ms = 90_000) =>
  eventually(
    async () =>
      since(from, "session.state").some((m) => m.sessionId === "s1" && m.state === "idle"),
    ms,
  );

/** Runs `check`, and on failure says what the node and the session's screen said. */
async function telling<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    const log = await readFile(join(home, "node.log"), "utf8").catch(() => "(none)");
    console.log("NODE LOG\n", log.slice(-6000));
    console.log("PROCESSES", processesOfNode(), await service().catch(String));
    console.log("STATES", JSON.stringify(cloud.messages("session.state").slice(-5)));
    console.log("MODEL WAS ASKED", JSON.stringify(model.asked.map((a) => a.slice(-300))));
    console.log("ERRORS", JSON.stringify(cloud.messages("error")));
    cloud.send({
      v: 1,
      type: "terminal.open",
      streamId: `dbg${Date.now()}`,
      sessionId: "s1",
      cols: 120,
      rows: 40,
    });
    await Bun.sleep(2000);
    const seen = cloud
      .messages("terminal.output")
      .map((m) => Buffer.from(m.data, "base64").toString());
    console.log("SCREEN", seen.join("").slice(-4000));
    throw error;
  }
}

beforeAll(async () => {
  if (!enabled) return;
  dir = await realpath(await mkdtemp(join(homedir(), "dpn-e2e-")));
  work = join(dir, "work", "my app");
  await writeFile(join(dir, "private.txt"), "canary-outside-7301");
  const profile = join(dir, "profile");
  await mkdir(profile);
  await writeFile(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  model = new FakeAnthropic((last, tools) => {
    if (last.includes("nanobot:items"))
      return {
        text: JSON.stringify({ kind: "result", summary: "one", items: [{ number: "4821" }] }),
      };
    // Without tools it is the CLI's own small question, as for a title.
    if (!tools.length) return { text: "ok" };
    if (last.includes("RESULT")) return { text: `SAW ${last.slice(0, 300)}` };
    const bash = (command: string) => ({ tool: "Bash", input: { command, description: "x" } });
    if (last.includes("please-touch")) return bash("touch made.txt");
    if (last.includes("please-outside")) return bash(`cat "${slashed(join(dir, "private.txt"))}"`);
    if (last.includes("please-brief")) return { tool: `mcp__${DEVPIT_MCP_NAME}__brief`, input: {} };
    if (last.includes("please-agents"))
      return { tool: `mcp__${DEVPIT_MCP_NAME}__agents_list`, input: {} };
    return { text: "HEARD you" };
  });
  cloud = new FakeCloud({
    pairing: { token: TOKEN, nodeId: "n1", accountId: "acc1" },
    capabilities: [MEMORY_CLOUD],
  });
  env = {
    ...(process.env as Record<string, string>),
    DEVPIT_NODE_CLOUD: cloud.url,
    CLAUDE_CONFIG_DIR: profile,
    ANTHROPIC_BASE_URL: model.url,
    ANTHROPIC_AUTH_TOKEN: "not-a-token",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}, 60_000);

afterAll(async () => {
  if (!enabled) return;
  const told = `Permission prompts that came again after an answer: ${cameAgain.length}\n${cameAgain.map((each) => `- ${each}\n`).join("")}`;
  console.log(told);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, told);
  cloud.stop();
  model.stop();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe.if(enabled)("the node on native Windows", () => {
  test("its installer asks no administrator nor question, and the service is up", async () => {
    // Where Git and Claude Code are put by default, no other account can change them.
    expect((await detectClaude()).installed).toBe(true);
    expect(gitBash()).toHaveProperty("git");
    const log = join(dir, "setup.log");
    const ran = await start([
      setup,
      "/VERYSILENT",
      "/SUPPRESSMSGBOXES",
      "/NORESTART",
      `/LOG=${log}`,
    ]);
    if (ran.code !== 0 || !existsSync(binary)) {
      console.log((await readFile(log, "utf8")).slice(-3000));
      const [version = ""] = await readdir(join(app, "versions"));
      const put = join(app, "versions", version, "devpit-node.exe");
      console.log("BY HAND", await start([put, "service", "install"]));
      for (const at of [app, home]) console.log(at, await readdir(at).catch(String));
      console.log(await readFile(join(home, "service.json"), "utf8").catch(String));
    }
    expect(ran.code).toBe(0);
    const status = await cli("service", "status");
    if (status.code !== 0) console.log(await cli("service", "install"));
    expect(status.out).toMatch(/active, restarted 0 times\r?\nAt logon: +yes/);
    expect((await logon()).out).toContain("--headless");
  }, 180_000);

  test("it pairs and connects as Windows, the common folders open with no command", async () => {
    const paired = await cli("pair", "--name", "win-box");
    expect(`${paired.out}${paired.err}`).toContain("Paired as node n1");
    await telling(async () => {
      const hello = await cloud.waitFor("hello", () => true, 30_000);
      expect(hello.node).toMatchObject({ os: "windows" });
      await eventually(
        async () =>
          cloud
            .messages("settings.state")
            .some(
              ({ settings: { allowList } }) =>
                allowList.mode === "auto" && allowList.folders.includes(slashed(dirname(dir))),
            ),
        20_000,
      );
      const { settings } = await cloud.waitFor(
        "settings.state",
        (m) => m.settings.checks !== undefined,
        40_000,
      );
      expect(settings.clis[0]).toMatchObject({ name: "claude", installed: true });
      expect(settings.checks).toContainEqual(
        expect.objectContaining({ id: "isolation", ok: false, required: false }),
      );
    });
  }, 120_000);

  test("an assistant's turn runs Claude Code, whose devpit MCP call the cloud answers", async () => {
    await telling(async () => {
      cloud.send({
        v: 1,
        type: "turn.start",
        turnId: "t1",
        agent: { id: "a1", type: "assistant", name: "Main", prompt: "Be brief.", cli: "claude" },
        input: { source: "operator", text: "please-agents" },
        mcp: { servers: [], loadCliServers: false },
      });
      const call = await cloud.waitFor("tool.call", (m) => m.tool === "agents_list", 60_000);
      cloud.send({
        v: 1,
        type: "tool.result",
        re: call.id as string,
        ok: true,
        content: [{ type: "text", text: "dev-agent" }],
        data: false,
      });
      const done = await cloud.waitFor("turn.done", (m) => m.turnId === "t1", 60_000);
      expect(done).toMatchObject({ status: "ok" });
      expect(done.result).toContain("dev-agent");
    });
  }, 150_000);

  test("a NanoBot's run ends with its findings", async () => {
    await telling(async () => {
      cloud.send({
        v: 1,
        type: "nanobot.start",
        runId: "run1",
        nanobot: { id: "bot1", name: "Invoices" },
        model: "haiku",
        instruction: "please-nanobot",
        fields: [{ name: "number", about: "The invoice's number" }],
        items: [{ subject: "Invoice 4821" }],
        answers: [],
      });
      const done = await cloud.waitFor("nanobot.done", (m) => m.runId === "run1", 90_000);
      expect(done).toMatchObject({
        status: "ok",
        outcome: { kind: "result", items: [{ number: "4821" }] },
      });
    });
  }, 120_000);

  test("a real session opens in a project just created, reads its brief by the MCP and goes idle", async () => {
    // Made after the node started, and never named to it.
    await mkdir(work, { recursive: true });
    await writeFile(join(work, "README.md"), "# my app\n");
    await telling(async () => {
      cloud.send({
        v: 1,
        type: "session.start",
        sessionId: "s1",
        agentId: "dev1",
        taskId: "task1",
        folder: slashed(work),
        cli: "claude",
        purpose: "task",
        brief: "please-brief",
        permission: "default",
        mcp: { servers: [], loadCliServers: false },
      });
      // A folder nobody listed: Claude Code asks about it, until its person trusts it here.
      await eventually(
        async () => since(0, "session.state").some((m) => m.state === "waiting"),
        60_000,
      );
      expect(model.asked.some((a) => a.includes("please-brief"))).toBe(false);
      expect(await cli("config", "set", "trusted-folders.add", work)).toMatchObject({ code: 0 });
      await idle();
      expect(model.asked.some((a) => a.includes("RESULT") && a.includes("please-brief"))).toBe(
        true,
      );
    });
  }, 120_000);

  test("it runs a command in its folder, and one that reads outside is refused", async () => {
    await telling(async () => {
      /**
       * Has it run a command, and answers the prompt that must come first. That very prompt may
       * come once more when its answer did not close it, and is answered as its person would.
       */
      const run = async (
        text: string,
        command: string,
        choice: "yes" | "no",
        ran: () => boolean,
      ) => {
        const from = cloud.received.length;
        cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text });
        const states = () => since(from, "session.state").filter((m) => m.sessionId === "s1");
        const asks = () => [
          ...new Map(states().flatMap(({ ask }) => (ask?.request ? [[ask.id, ask]] : []))).values(),
        ];
        const answer = (askId: string) => {
          const by = { kind: "operator", id: "u1", name: "Ana" } as const;
          cloud.send({ v: 1, type: "session.answer", sessionId: "s1", askId, choice, by });
        };
        await eventually(async () => asks().length > 0, 40_000);
        const [first] = asks();
        expect(JSON.stringify(first?.request)).toContain(command);
        answer(first?.id ?? "");
        const over = () => states().some((m) => m.state === "idle");
        await eventually(async () => over() || asks().length > 1, 90_000);
        if (asks().length > 1) {
          cameAgain.push(`\`${command}\`, answered "${choice}"`);
          const second = asks()[1];
          // The same call, whose first answer the node says did nothing, and which did not run.
          expect(second?.request).toEqual(first?.request);
          await eventually(async () =>
            since(from, "error").some(
              (m) => m.code === "ask_closed" && m.message.includes("did not close at this answer"),
            ),
          );
          expect([over(), ran()]).toEqual([false, false]);
          answer(second?.id ?? "");
          await eventually(async () => over() || asks().length > 2, 90_000);
          if (asks().length > 2) cameAgain.push(`\`${command}\`, a third time`);
        }
        expect(asks().length).toBeLessThanOrEqual(2);
        expect(ran()).toBe(choice === "yes");
      };
      await run("please-touch", "touch made.txt", "yes", () => existsSync(join(work, "made.txt")));
      const leaked = () => model.asked.join("\n").includes("canary-outside-7301");
      await run("please-outside", "private.txt", "no", leaked);
    });
  }, 480_000);

  test("the guard answers a git command well within its time", async () => {
    const took: number[] = [];
    for (let i = 0; i < 5; i++) {
      const at = performance.now();
      const proc = Bun.spawn([binary, "hook", "PreToolUse", "default", slashed(work)], {
        env,
        stdin: new TextEncoder().encode(
          JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status" }, cwd: work }),
        ),
        stdout: "ignore",
        stderr: "pipe",
      });
      expect([await proc.exited, await new Response(proc.stderr).text()]).toEqual([0, ""]);
      took.push(Math.round(performance.now() - at));
    }
    console.log("guard, ms:", took.join(" "));
    expect(Math.max(...took)).toBeLessThan(5000);
  }, 60_000);

  test("ended by force, the node is started again and takes the same session back", async () => {
    await telling(async () => {
      const { node } = await service();
      const from = cloud.received.length;
      process.kill(node?.pid ?? 0, "SIGKILL");
      await idle(from, 60_000);
      expect((await service()).node?.pid).not.toBe(node?.pid);
      const sent = cloud.received.length;
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "again" });
      await eventually(async () => model.asked.some((a) => a.includes("again")), 30_000);
      await idle(sent);
    });
  }, 120_000);

  test("what the account starts at logon brings the node back", async () => {
    await telling(async () => {
      const { supervisor, node } = await service();
      const value = /REG_SZ\s+(.+?)\r?\n/.exec((await logon()).out)?.[1] ?? "";
      process.kill(supervisor.pid, "SIGKILL");
      process.kill(node?.pid ?? 0, "SIGKILL");
      const from = cloud.received.length;
      // The entry as Windows runs it: its whole text, by a system's process, with nothing of ours.
      const started = await start([
        "powershell.exe",
        "-NoProfile",
        "-Command",
        `(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='${value}'}).ReturnValue`,
      ]);
      expect(started.out.trim()).toBe("0");
      await idle(from, 60_000);
      expect((await service()).supervisor.pid).not.toBe(supervisor.pid);
    });
  }, 90_000);

  test("installed again over itself, it goes on with its pairing and its session open", async () => {
    await telling(async () => {
      const before = await service();
      const from = cloud.received.length;
      const ran = await start([setup, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]);
      expect(ran.code).toBe(0);
      expect((await cli("service", "status")).out).toContain("active, restarted 0 times");
      expect((await service()).node?.pid).not.toBe(before.node?.pid);
      await idle(from, 60_000);
      const asked = cloud.received.length;
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "over" });
      await idle(asked, 60_000);
    });
  }, 180_000);

  test("an update restarts it on the new version, its session still open", async () => {
    const release = join(dir, "release");
    const asset = "devpit-node-windows-x64.exe";
    await mkdir(release);
    const built = await start([
      process.execPath,
      join(root, "apps/daemon/scripts/build.ts"),
      "--version",
      NEWER,
      "--outfile",
      join(release, asset),
    ]);
    expect(built.code).toBe(0);
    await writeFile(join(release, "VERSION"), `${NEWER}\n`);
    const sums: string[] = [];
    for (const file of [asset, "VERSION"])
      sums.push(
        `${createHash("sha256")
          .update(await readFile(join(release, file)))
          .digest("hex")}  ${file}`,
      );
    await writeFile(join(release, "SHA256SUMS"), `${sums.join("\n")}\n`);
    await telling(async () => {
      const from = cloud.received.length;
      const updated = await cli("update", "--from", release, "--unsigned");
      expect([updated.code, updated.err]).toEqual([0, ""]);
      expect((await cli("--version")).out.trim()).toBe(NEWER);
      await idle(from, 60_000);
    });
  }, 240_000);

  test("uninstalled, it leaves no process, no start at logon and no file, but its data", async () => {
    // What a link inside it leads to is nobody's to delete.
    const kept = join(dir, "kept");
    await mkdir(kept);
    await writeFile(join(kept, "file.txt"), "x");
    await symlink(kept, join(app, "versions", "elsewhere"), "junction");
    const uninstall = join(app, "unins000.exe");
    const ran = await start([uninstall, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"]);
    expect(ran.code).toBe(0);
    // The uninstaller goes on from a copy of itself.
    await eventually(async () => !existsSync(app), 60_000).catch(() => {});
    expect(processesOfNode()).toEqual([]);
    expect(existsSync(app)).toBe(false);
    expect((await logon()).code).not.toBe(0);
    expect(existsSync(join(kept, "file.txt"))).toBe(true);
    const path = await start(["reg.exe", "query", "HKCU\\Environment", "/v", "Path"]);
    expect(path.out).not.toContain("devpit-agents");
    expect(existsSync(join(home, "credentials.json"))).toBe(true);
    expect(windowsProcesses().filter((p) => p.name.toLowerCase() === "claude.exe")).toEqual([]);
  }, 120_000);
});
