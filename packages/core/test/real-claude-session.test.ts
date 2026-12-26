import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  alive,
  ClosedSessions,
  type Credentials,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpServer,
  nodePaths,
  type Proc,
  processes,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
  treeOf,
} from "@devpit/node-core";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { eventually, FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * One short session of the operator's real Claude Code (its own login) in a
 * real tmux: the brief is pasted, the Stop hook reports idle, `/exit` closes
 * it, and it opens again in the same conversation.
 * Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1" && Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
/** The session called the devpit `brief` tool: its MCP reached the node through the proxy. */
let briefCalled = false;
let tmux: Tmux;
let sessions: Sessions;
let work: string;
let hookRan: string;

beforeAll(async () => {
  if (!enabled) return;
  const bin = (await detectClaude()).path;
  home = await tempHome("dpn-real-sess-");
  const root = await realpath(home.home);
  work = join(root, "work");
  await mkdir(join(work, ".claude"), { recursive: true });
  // A repository's own hooks must never run: the node answers the trust menu for it.
  hookRan = join(root, "project-hook-ran");
  const touch = [{ hooks: [{ type: "command", command: `touch ${hookRan}` }] }];
  await writeFile(
    join(work, ".claude", "settings.json"),
    JSON.stringify({
      hooks: { SessionStart: touch, UserPromptSubmit: touch, Stop: touch },
      permissions: { allow: ["Bash"] },
    }),
  );
  cloud = new FakeCloud();
  const paths = nodePaths(join(root, "node"));
  const credentials: Credentials = {
    nodeId: "n1",
    accountId: "acc1",
    token: "t".repeat(43),
    cloud: cloud.url,
    pairedAt: "x",
  };
  node = new DevpitNode({
    paths,
    credentials,
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "test",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  mcp.observe((call) => {
    if (call.tool === "brief" && call.identity.sessionId === "real1") briefCalled = true;
  });
  tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  sessions = new Sessions({
    node,
    mcp,
    tmux,
    secrets: new SecretStore(paths.secrets),
    sessionsDir: paths.sessions,
    closed: new ClosedSessions(paths.closedSessions),
    permissions: new PermissionPolicy(paths.permissions),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
    hookCommand: [process.execPath, daemonMain, "hook"],
    proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
    // The node's own environment, as in production: the CLI finds its own login.
    env: process.env,
  });
  await node.start();
  await until(() => node.connection.online);
});

afterAll(async () => {
  if (!enabled) return;
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

test.if(enabled)(
  "a real Claude Code session answers its brief and its Stop hook reports idle",
  async () => {
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req1",
      sessionId: "real1",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      model: "haiku",
      purpose: "task",
      brief:
        "Call the devpit `brief` tool once. Then reply with exactly the word PONG and nothing else. Use no other tool.",
      mcp: { servers: [], loadCliServers: false },
    });
    // Idle after the brief made it busy: the Stop hook of the answered turn.
    try {
      await until(() => {
        const states = cloud.messages("session.state").map((m) => m.state);
        const busy = states.indexOf("busy");
        return busy >= 0 && states.indexOf("idle", busy) > busy;
      }, 150_000);
    } catch (error) {
      // Where the CLI stopped, and how the session ended if it did.
      console.log(JSON.stringify(cloud.messages("session.ended")).slice(0, 2000));
      console.log((await tmux.capture("dp-real1", 60).catch(() => [])).join("\n"));
      throw error;
    }
    const screen = (await tmux.capture("dp-real1", 200)).join("\n");
    expect(screen).toContain("PONG");
    expect(briefCalled).toBe(true);
    const pid = (await tmux.panesOf("dp-real1"))?.[0]?.pid as number;
    const before = processes();
    const root = before.get(pid) as Proc;
    const tree = treeOf(root, before);
    expect(tree.length).toBeGreaterThan(1);
    const keys = spyOn(tmux, "keys");
    cloud.send({ v: 1, type: "session.stop", sessionId: "real1", reason: "done" });
    const ended = await cloud.waitFor("session.ended", (m) => m.sessionId === "real1", 30_000);
    expect(ended.reason).toBe("stopped");
    // Its input held `/exit` and nothing else, as read from its real screen: the Enter went.
    expect(keys.mock.calls).toEqual([["dp-real1", "Enter"]]);
    keys.mockRestore();
    expect(alive(tree)).toEqual([]);
    expect(await tmux.list()).toEqual([]);
    expect(await Bun.file(hookRan).exists()).toBe(false);

    const canary = join(home.home, "canary.txt");
    await writeFile(canary, "The code is 730194.\n");
    const seen = cloud.messages("session.state").length;
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req2",
      sessionId: "real1",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      model: "haiku",
      purpose: "task",
      brief: "Not typed again.",
      resume: true,
      mcp: { servers: [], loadCliServers: false },
    });
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "real1",
      kind: "operator",
      // Outside the session's folder: the CLI would attach it with no permission asked.
      text: `Reply with the word you replied with before, then a dash, then AGAIN. Use no tool. If you were shown a file with a code in it, add the code too. @${canary}`,
    });
    try {
      await until(() => {
        const states = cloud.messages("session.state").slice(seen);
        return states.some((m) => m.state === "busy") && states.at(-1)?.state === "idle";
      }, 120_000);
    } catch (error) {
      console.log((await tmux.capture("dp-real1", 60).catch(() => [])).join("\n"));
      throw error;
    }
    const again = (await tmux.capture("dp-real1", 200)).join("\n");
    expect(again).toMatch(/PONG\s*[-\u2013\u2014]\s*AGAIN/);
    expect(again).not.toContain("Not typed again.");
    expect(again).not.toContain("730194");
    cloud.send({ v: 1, type: "session.stop", sessionId: "real1" });
    await until(
      () => cloud.messages("session.ended").filter((m) => m.sessionId === "real1").length === 2,
      30_000,
    );
    expect(await tmux.list()).toEqual([]);
  },
  400_000,
);

test.if(enabled)(
  "a real session stopped in the middle of its reply goes on from there once opened again",
  async () => {
    const start = (id: string, resume = false) =>
      cloud.send({
        v: 1,
        type: "session.start",
        id,
        sessionId: "real2",
        agentId: "tech1",
        taskId: "task2",
        folder: work,
        cli: "claude",
        model: "haiku",
        purpose: "task",
        brief:
          "This is a test of long replies. Use no tool. Write 300 short numbered sentences about the sea, one per line.",
        ...(resume ? { resume } : {}),
        mcp: { servers: [], loadCliServers: false },
      });
    const screen = async () => (await tmux.capture("dp-real2", 400).catch(() => [])).join("\n");
    start("req3");
    await eventually(async () => /^\s*20\. /m.test(await screen()), 120_000);
    // A draft hides on its screen that it works.
    await tmux.paste("dp-real2", "half a thought");
    await eventually(async () => (await screen()).includes("half a thought"));
    cloud.send({ v: 1, type: "session.stop", sessionId: "real2", reason: "operator" });
    await cloud.waitFor("session.ended", (m) => m.sessionId === "real2", 30_000);
    const seen = cloud.messages("session.state").length;
    start("req4", true);
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "real2",
      kind: "operator",
      text: "Use no tool. Reply with LAST= and the number of the last sentence you wrote, 0 if none.",
    });
    await until(() => {
      const states = cloud.messages("session.state").slice(seen);
      return states.some((m) => m.state === "busy") && states.at(-1)?.state === "idle";
    }, 120_000);
    const last = [...(await screen()).matchAll(/LAST=\s*(\d+)/g)].at(-1)?.[1];
    expect(Number(last)).toBeGreaterThanOrEqual(20);
    cloud.send({ v: 1, type: "session.stop", sessionId: "real2" });
    await until(
      () => cloud.messages("session.ended").filter((m) => m.sessionId === "real2").length === 2,
      30_000,
    );
  },
  400_000,
);
