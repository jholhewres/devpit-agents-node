import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * One short session of the operator's real Claude Code (its own login) in a
 * real tmux: the brief is pasted, the Stop hook reports idle, stop ends it.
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
    cloud.send({ v: 1, type: "session.stop", sessionId: "real1" });
    const ended = await cloud.waitFor("session.ended", (m) => m.sessionId === "real1", 30_000);
    expect(ended.sessionId).toBe("real1");
    expect(await tmux.list()).toEqual([]);
    expect(await Bun.file(hookRan).exists()).toBe(false);
  },
  200_000,
);
