import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectClaude, processes, treeOf } from "@devpit/node-core";
import { DEVPIT_MCP_NAME, MEMORY_CLOUD } from "@devpit/protocol";
import { FakeAnthropic } from "../../../../packages/core/test/fake-anthropic.ts";
import { eventually, FakeCloud } from "../../../../packages/core/test/fake-cloud.ts";

/**
 * The compiled node and the real Claude Code on a real Windows:
 * a turn and a session that run a command in Git Bash and call the devpit MCP,
 * and a session that outlives the node. Only the cloud and the model are faked.
 */
const enabled = process.platform === "win32" && process.env.DEVPIT_TEST_WINDOWS === "1";
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const TOKEN = "e2e-node-token-0123456789abcdefghijklmnopq";

let dir: string;
let binary: string;
let work: string;
let cloud: FakeCloud;
let model: FakeAnthropic;
let env: Record<string, string>;
let run: ReturnType<typeof Bun.spawn> | undefined;
let log = "";

async function cli(...args: string[]) {
  const proc = Bun.spawn([binary, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

function startNode(): void {
  const proc = Bun.spawn([binary, "run", "--debug"], { env, stdout: "pipe", stderr: "pipe" });
  run = proc;
  (async () => {
    for await (const chunk of proc.stderr) log += new TextDecoder().decode(chunk);
  })();
}

/** Runs `check`, and on failure says what the node and the session's screen said. */
async function telling<T>(check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    const pipes = cloud.messages("session.state").slice(-5);
    console.log("NODE LOG\n", log.slice(-6000), "\nSTATES", JSON.stringify(pipes));
    console.log("MODEL WAS ASKED", JSON.stringify(model.asked.map((a) => a.slice(0, 300))));
    console.log("ERRORS", JSON.stringify(cloud.messages("error")));
    cloud.send({
      v: 1,
      type: "terminal.open",
      streamId: "dbg",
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
  binary = join(dir, "devpit-node.exe");
  const build = Bun.spawnSync([
    process.execPath,
    join(root, "apps/daemon/scripts/build.ts"),
    "--outfile",
    binary,
  ]);
  if (build.exitCode !== 0) throw new Error(`build failed: ${build.stderr}`);
  work = join(dir, "work", "my app");
  await mkdir(work, { recursive: true });
  const profile = join(dir, "profile");
  await mkdir(profile);
  await writeFile(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  model = new FakeAnthropic((last) => {
    if (last.includes("RESULT")) return { text: `SAW ${last.slice(0, 300)}` };
    if (last.includes("please-bash"))
      return {
        tool: "Bash",
        input: { command: "echo made-by-$0 > made.txt && uname -s", description: "x" },
      };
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
    DEVPIT_NODE_HOME: join(dir, "node"),
    CLAUDE_CONFIG_DIR: profile,
    ANTHROPIC_BASE_URL: model.url,
    ANTHROPIC_AUTH_TOKEN: "not-a-token",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    TEMP: tmpdir(),
  };
}, 120_000);

afterAll(async () => {
  if (!enabled) return;
  run?.kill();
  cloud.stop();
  model.stop();
  await rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe.if(enabled)("the node on native Windows", () => {
  test("it pairs, allows a folder and connects as Windows", async () => {
    expect((await detectClaude()).installed).toBe(true);
    const paired = await cli("pair", "--cloud", cloud.url, "--name", "win-box");
    expect(`${paired.out}${paired.err}`).toContain("Paired as node n1");
    const added = await cli("folders", "add", work);
    expect([added.code, added.err]).toEqual([0, ""]);
    startNode();
    await telling(async () => {
      const hello = await cloud.waitFor("hello", () => true, 30_000);
      expect(hello.node).toMatchObject({ os: "windows" });
      const { settings } = await cloud.waitFor("settings.state", () => true, 20_000);
      expect(settings.allowList.folders).toEqual([work.replaceAll("\\", "/")]);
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

  test("a real session opens, gets its brief, reads it by the MCP and goes idle", async () => {
    await telling(async () => {
      cloud.send({
        v: 1,
        type: "session.start",
        sessionId: "s1",
        agentId: "dev1",
        taskId: "task1",
        folder: work.replaceAll("\\", "/"),
        cli: "claude",
        purpose: "task",
        brief: "please-brief",
        permission: "auto",
        mcp: { servers: [], loadCliServers: false },
      });
      await cloud.waitFor(
        "session.state",
        (m) => m.sessionId === "s1" && m.state === "idle",
        90_000,
      );
      expect(model.asked.some((a) => a.startsWith("RESULT") && a.includes("please-brief"))).toBe(
        true,
      );
    });
  }, 120_000);

  test("killed and started again, the node takes the same session back and types in it", async () => {
    await telling(async () => {
      run?.kill("SIGKILL");
      await run?.exited;
      const seen = cloud.received.length;
      startNode();
      await eventually(
        async () =>
          cloud.received
            .slice(seen)
            .some(({ message: m }) => m.type === "session.state" && m.state === "idle"),
        40_000,
      );
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "again" });
      await eventually(async () => model.asked.some((a) => a.includes("again")), 30_000);
    });
  }, 90_000);

  test("stopped, the session leaves no process behind", async () => {
    await telling(async () => {
      cloud.send({ v: 1, type: "session.stop", sessionId: "s1" });
      await cloud.waitFor("session.ended", (m) => m.sessionId === "s1", 30_000);
      const own = { pid: run?.pid ?? 0, started: processes().get(run?.pid ?? 0)?.started ?? "" };
      expect(treeOf(own)).toHaveLength(1);
      expect(existsSync(join(dir, "node", "sessions", "s1"))).toBe(false);
    });
  }, 60_000);
});
