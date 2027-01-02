import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { groupOf, rootOf, tmuxSocketFor } from "@devpit/node-core";
import { MEMORY_CLOUD, type TurnStart } from "@devpit/protocol";
import { eventually, FakeCloud, until } from "../../../packages/core/test/fake-cloud.ts";
import { fakeClaudeE2e } from "./fake-claude-e2e.ts";

/**
 * The node's MVP path against a local cloud stub, through the compiled
 * binary: pair, allow a folder, run, an assistant turn that calls the devpit
 * MCP, a technical session in tmux that reports, a live terminal, peer
 * messages, stop and shutdown. Only Claude Code is faked; tmux is real.
 */
const tmuxBin = Bun.which("tmux");
const hasTmux = tmuxBin !== null;
const TOKEN = "e2e-node-token-0123456789abcdefghijklmnopq";
const root = new URL("../../../", import.meta.url).pathname;

let dir: string;
let binary: string;
let cloud: FakeCloud;
let env: Record<string, string>;
let work: string;
let run: ReturnType<typeof Bun.spawn> | undefined;
let runLog = "";

function cli(args: string[]) {
  const proc = Bun.spawnSync([binary, ...args], { env });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

/** Runs the binary without blocking this process, which also serves the cloud stub. */
async function cliAsync(args: string[]) {
  const proc = Bun.spawn([binary, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

function tmux(args: string[]) {
  const proc = Bun.spawnSync([
    "tmux",
    "-L",
    tmuxSocketFor(env.DEVPIT_NODE_HOME as string),
    ...args,
  ]);
  return proc.stdout.toString();
}

beforeAll(async () => {
  if (!hasTmux) return;
  dir = await realpath(await mkdtemp(join(tmpdir(), "devpit-node-e2e-")));
  binary = join(dir, "devpit-node");
  const build = Bun.spawnSync(
    [process.execPath, join(root, "apps/daemon/scripts/build.ts"), "--outfile", binary],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (build.exitCode !== 0) throw new Error(`build failed: ${build.stderr.toString()}`);
  const bin = join(dir, "bin");
  await fakeClaudeE2e(bin);
  work = join(dir, "home", "work", "app");
  await mkdir(work, { recursive: true });
  await mkdir(join(dir, "home"), { recursive: true });
  // An Anchored on the PATH and in its usual home, that writes down any run: the node starts neither.
  for (const at of [bin, join(dir, "home", ".anchored", "bin")]) {
    await mkdir(at, { recursive: true });
    await Bun.write(
      join(at, "anchored"),
      `#!/bin/sh\necho "$0 $*" >> ${join(dir, "anchored-ran")}\n`,
    );
    chmodSync(join(at, "anchored"), 0o755);
  }
  // A cloud that keeps the agents' memory, as every cloud the node now pairs with.
  cloud = new FakeCloud({
    pairing: { token: TOKEN, nodeId: "n1", accountId: "acc1" },
    capabilities: [MEMORY_CLOUD],
  });
  env = {
    HOME: join(dir, "home"),
    DEVPIT_NODE_HOME: join(dir, "node"),
    // The tmux the suite found: the same run on every machine.
    PATH: `${bin}:${dirname(tmuxBin as string)}:/usr/bin:/bin`,
  };
}, 120_000);

afterAll(async () => {
  if (!hasTmux) return;
  run?.kill("SIGKILL");
  tmux(["kill-server"]);
  cloud.stop();
  await rm(dir, { recursive: true, force: true });
});

function startNode(): void {
  const proc = Bun.spawn([binary, "run"], { env, stdout: "pipe", stderr: "pipe" });
  run = proc;
  (async () => {
    for await (const chunk of proc.stderr) runLog += new TextDecoder().decode(chunk);
  })();
}

async function answerTool(tool: string, text: string) {
  const call = await cloud.waitFor("tool.call", (m) => m.tool === tool, 20_000);
  cloud.send({
    v: 1,
    type: "tool.result",
    re: call.id as string,
    ok: true,
    content: [{ type: "text", text }],
    data: false,
  });
  return call;
}

describe.if(hasTmux)("end to end against a local cloud stub", () => {
  test("the compiled binary pairs through a device grant and stores 0600 credentials", async () => {
    const r = await cliAsync(["pair", "--cloud", cloud.url, "--name", "e2e-box"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("WDJB-MJHT");
    expect(r.out).toContain("Paired as node n1");
    expect(r.out + r.err).not.toContain(TOKEN);
    expect((await stat(join(dir, "node", "credentials.json"))).mode & 0o777).toBe(0o600);
    expect(cloud.grants).toHaveLength(1);
    expect(cloud.grants[0]).toMatchObject({ name: "e2e-box" });
  }, 30_000);

  test("doctor passes with no folder added, with the fake Claude Code logged in and real tmux", async () => {
    const doctor = await cliAsync(["doctor"]);
    expect(doctor.out).toMatch(/ok\s+tmux/);
    expect(doctor.out).toMatch(/ok\s+claude login/);
    expect(doctor.code).toBe(0);
  });

  test("run connects with the token in the upgrade header and sends settings and health", async () => {
    const folder = join(dir, "node", "nanobot-operations", "check");
    const script = "#!/bin/sh\necho operation-private-text\n";
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, "demo"), script, { mode: 0o700 });
    startNode();
    const hello = await cloud.waitFor("hello", () => true, 20_000);
    expect(cloud.authorizations).toContain(`Bearer ${TOKEN}`);
    expect(JSON.stringify(hello)).not.toContain(TOKEN);
    expect(hello.capabilities).toContain("turn.once");
    expect(hello.capabilities).toContain("turn.keep");
    expect(hello.capabilities).toContain("nanobots.operation");
    expect(hello.capabilities).toContain("nanobots.approved_tools");
    expect(hello.capabilities).toContain("nanobots.attempts");
    // This one does not say whom it is logged in to, so whether it searches is not known.
    expect(hello.capabilities).not.toContain("nanobots.web");
    const settings = await cloud.waitFor("settings.state", () => true, 10_000);
    expect(settings.settings.name).toBe("e2e-box");
    expect(settings.settings.nanobotOperations).toEqual([
      {
        action: "check",
        target: "demo",
        revision: new Bun.CryptoHasher("sha256").update(script).digest("hex"),
      },
    ]);
    expect(JSON.stringify(cloud.raw)).not.toContain("operation-private-text");
    expect(settings.settings.allowList).toEqual({
      folders: [await realpath(join(dir, "home"))],
      signed: false,
      mode: "auto",
    });
    expect(settings.settings.clis.find((c) => c.name === "claude")?.loggedIn).toBe(true);
    expect(JSON.stringify(cloud.raw)).not.toContain("never-read@example.com");
    const own = await cloud.waitFor("mcp.state", () => true, 15_000);
    expect(own).toMatchObject({
      // Paired for the first time here, so both are on.
      allowed: true,
      skills: "on",
      servers: [{ name: "github", transport: "stdio", scope: "user" }],
    });
    expect(JSON.stringify(cloud.raw) + runLog).not.toContain("never-sent");
    await eventually(async () => cli(["status"]).out.includes("Connected:  yes"), 10_000);
  }, 40_000);

  test("an assistant turn streams through headless Claude Code, whose devpit MCP call the cloud answers", async () => {
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "t1",
      agent: {
        id: "assistant1",
        type: "assistant",
        name: "Main",
        prompt: "Be brief.",
        cli: "claude",
      },
      input: { source: "operator", text: "hello node" },
      mcp: { servers: [], loadCliServers: false },
    });
    const call = await answerTool("agents_list", "dev-agent (technical)");
    expect(call.process).toMatchObject({
      category: "assistant",
      agentId: "assistant1",
      turnId: "t1",
    });
    const done = await cloud.waitFor("turn.done", (m) => m.turnId === "t1", 20_000);
    expect(done.status).toBe("ok");
    expect(done.result).toContain("You said: hello node");
    // agents_list returns names others wrote: the node hands it to the CLI wrapped as data.
    expect(done.result).toContain('agents: <data source="devpit:agents_list"');
    expect(done.result).toContain("dev-agent (technical)\n</data");
    const events = cloud.messages("turn.event").map((e) => e.event);
    expect(events[0]?.kind).toBe("init");
    expect(events.map((e) => e.kind)).toContain("tool_use");
    // The node answered it: what it gave is told.
    expect(events.find((e) => e.kind === "tool_result")).toMatchObject({
      text: expect.stringContaining("dev-agent (technical)"),
    });
  }, 40_000);

  test("a session outside the allowed folders is refused", async () => {
    cloud.send({
      v: 1,
      type: "session.start",
      id: "bad1",
      sessionId: "s-bad",
      agentId: "dev1",
      taskId: "task1",
      folder: dir,
      cli: "claude",
      purpose: "task",
      brief: "x",
      mcp: { servers: [], loadCliServers: false },
    });
    const error = await cloud.waitFor("error", (m) => m.re === "bad1", 10_000);
    expect(error.code).toBe("folder_not_allowed");
  });

  test("a technical session runs in tmux, gets its brief, reports through the cloud and goes idle", async () => {
    cloud.send({
      v: 1,
      type: "session.start",
      sessionId: "s1",
      agentId: "dev1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      purpose: "task",
      brief: "Fix the failing test, then please-report",
      priority: "operator",
      project: { id: "p1", name: "App", folder: work },
      mcp: { servers: [], loadCliServers: false },
    });
    const call = await answerTool("report", "Report received.");
    // The cloud keeps a finished report in the project's memory: the node says the session speaks for it.
    expect(call.memory).toMatchObject({ project: true });
    expect(call.process).toMatchObject({
      category: "session",
      sessionId: "s1",
      agentId: "dev1",
      taskId: "task1",
    });
    expect(call.args).toEqual({ status: "done", summary: "Fixed the failing test" });
    await cloud.waitFor("session.state", (m) => m.sessionId === "s1" && m.state === "idle", 20_000);
    // Said as it is now, and not as it was when the node connected.
    await eventually(
      async () => /Sessions: +1(?: \(1 idle\))?\nTurns: +0\n/.test(cli(["status"]).out),
      10_000,
    );
    expect(tmux(["list-sessions", "-F", "#{session_name}"])).toContain("dp-s1");
    await eventually(
      async () =>
        tmux(["capture-pane", "-p", "-t", "=dp-s1:"]).includes("REPORTED<<Report received.>>"),
      10_000,
    );
    // What the session remembers, the cloud answers.
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "operator",
      text: "please-recall",
    });
    const search = await answerTool(
      "memory_search",
      "Session report (task task1): Fixed the failing test",
    );
    expect(search.memory).toMatchObject({ project: true });
    await eventually(
      async () =>
        tmux(["capture-pane", "-p", "-J", "-S", "-40", "-t", "=dp-s1:"]).includes(
          "Session report (task task1): Fixed the failing test",
        ),
      15_000,
    );
  }, 60_000);

  test("the web watches the pane live and types into it", async () => {
    cloud.send({
      v: 1,
      type: "terminal.open",
      streamId: "w1",
      sessionId: "s1",
      cols: 120,
      rows: 30,
    });
    await cloud.waitFor("terminal.output", (m) => m.streamId === "w1", 10_000);
    // Typing is off until the operator turns it on at the node.
    cloud.send({
      v: 1,
      type: "terminal.input",
      id: "k0",
      streamId: "w1",
      data: Buffer.from("refused\r").toString("base64"),
    });
    expect((await cloud.waitFor("error", (m) => m.re === "k0", 10_000)).code).toBe(
      "terminal_input_off",
    );
    expect(cli(["terminal", "input", "allow"]).code).toBe(0);
    cloud.send({
      v: 1,
      type: "terminal.input",
      streamId: "w1",
      data: Buffer.from("typed from the web\r").toString("base64"),
    });
    const seen = () =>
      cloud
        .messages("terminal.output")
        .map((m) => Buffer.from(m.data, "base64").toString())
        .join("");
    await until(() => seen().includes("GOT<<typed from the web>>"), 15_000);
    cloud.send({ v: 1, type: "terminal.close", streamId: "w1" });
    await cloud.waitFor("terminal.closed", (m) => m.streamId === "w1", 10_000);
  }, 40_000);

  test("a peer message reaches the session marked as data", async () => {
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "peer",
      text: "The API now returns 201",
      from: { kind: "session", id: "s2", name: "Backend" },
    });
    await eventually(
      async () =>
        tmux(["capture-pane", "-p", "-J", "-S", "-200", "-t", "=dp-s1:"]).includes(
          "The API now returns 201",
        ),
      15_000,
    );
    const text = tmux(["capture-pane", "-p", "-J", "-S", "-200", "-t", "=dp-s1:"]);
    expect(text).toContain("Peer message from session Backend (s2)");
    expect(text).toContain('<data source="devpit:peer"');
    expect(text).toContain("The API now returns 201");
  }, 40_000);

  test("session.stop ends the session and its tmux session", async () => {
    cloud.send({ v: 1, type: "session.stop", sessionId: "s1" });
    const ended = await cloud.waitFor("session.ended", (m) => m.sessionId === "s1", 15_000);
    await eventually(async () => /Sessions: +0\n/.test(cli(["status"]).out), 10_000);
    expect(ended.reason).toBe("stopped");
    expect(tmux(["list-sessions", "-F", "#{session_name}"])).not.toContain("dp-s1");
  }, 30_000);

  test("kill -9 on the node: the next one ends its turns' programs and takes its sessions back", async () => {
    cloud.send({
      v: 1,
      type: "session.start",
      sessionId: "s3",
      agentId: "dev1",
      taskId: "task2",
      folder: work,
      cli: "claude",
      purpose: "task",
      brief: "Wait here",
      priority: "operator",
      mcp: { servers: [], loadCliServers: false },
    });
    const idle = () =>
      cloud.messages("session.state").filter((m) => m.sessionId === "s3" && m.state === "idle");
    await until(() => idle().length > 0, 20_000);
    const t9: TurnStart = {
      v: 1,
      type: "turn.start",
      turnId: "t9",
      agent: { id: "assistant1", type: "assistant", name: "Main", prompt: "x", cli: "claude" },
      input: { source: "operator", text: "please-hang" },
      mcp: { servers: [], loadCliServers: false },
    };
    cloud.send(t9);
    await cloud.waitFor("turn.event", (m) => m.turnId === "t9", 20_000);
    const owned = await Bun.file(join(dir, "node", "run", "owned.json")).json();
    const cli9 = owned.groups[0] as { pid: number; started: string };
    await eventually(async () => groupOf(cli9).length === 2, 10_000);
    const turn = groupOf(cli9);
    const pane = () => tmux(["list-panes", "-t", "=dp-s3:", "-F", "#{pane_pid}"]).trim();
    const session = pane();
    run?.kill("SIGKILL");
    await run?.exited;
    const still = () => turn.filter((p) => rootOf(p.pid)?.started === p.started).length;
    // The case is real: nothing ended them with the node.
    expect(still()).toBe(2);

    const before = idle().length;
    startNode();
    await until(() => idle().length > before, 20_000);
    expect(still()).toBe(0);
    expect(pane()).toBe(session);
    // The turn that ran as the node was killed may have acted: sent again, it does not run.
    cloud.send(t9);
    const again = await cloud.waitFor("turn.done", (m) => m.turnId === "t9", 15_000);
    expect(again.error).toMatchObject({
      code: "already_ran",
      message: expect.stringContaining("How it ended is not known"),
    });
    cloud.send({ v: 1, type: "session.stop", sessionId: "s3" });
    await cloud.waitFor("session.ended", (m) => m.sessionId === "s3", 15_000);
    expect(rootOf(Number(session))).toBeUndefined();
  }, 60_000);

  test("no process of the node ran Anchored, nor kept a memory of its own", async () => {
    expect(existsSync(join(dir, "anchored-ran"))).toBe(false);
    for (const kept of ["anchored-home", "index.json", "scopes"])
      expect(existsSync(join(dir, "node", "memory", kept))).toBe(false);
  });

  test("SIGTERM stops the node cleanly, a request for the person open, and status shows it stopped", async () => {
    cloud.send({
      v: 1,
      type: "action.ask",
      actionId: "ask1",
      agent: "Ana",
      title: "Key of the DNS service",
      wanted: { kind: "service", host: "api.example.com", agentId: "a1", taskId: "t1" },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    await cloud.waitFor("action.state", (m) => m.actionId === "ask1", 10_000);
    run?.kill("SIGTERM");
    const code = await Promise.race([run?.exited, Bun.sleep(10_000).then(() => "timeout")]);
    expect(code).toBe(0);
    expect(cli(["status"]).out).toContain("Running:    no");
    expect(runLog).not.toContain(TOKEN);
  }, 20_000);
});
