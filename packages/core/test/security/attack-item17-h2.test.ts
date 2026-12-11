import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  InMemoryBackend,
  McpServer,
  Memory,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import { PermissionPolicy } from "../../src/sessions/permissions.ts";
import { fakeClaudeTui } from "../fake-claude-tui.ts";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

const hasTmux = Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let elsewhere: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let tmux: Tmux;
let sessions: Sessions;

beforeEach(async () => {
  if (!hasTmux) return;
  home = await tempHome("dpn-hole-");
  root = await realpath(home.home);
  work = join(root, "work", "app");
  elsewhere = join(root, "work", "other");
  await mkdir(work, { recursive: true });
  await mkdir(elsewhere, { recursive: true });
  const bin = await fakeClaudeTui(join(root, "bin"));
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
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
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
    env: { PATH: process.env.PATH, HOME: root, FAKE_CLAUDE_LOG: join(root, "claude") },
    pollMs: 100,
    briefFallbackMs: 5000,
  });
  await node.start();
  await until(() => node.connection.online);
});

afterEach(async () => {
  if (!hasTmux) return;
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

type Answer = { result: { isError?: boolean; content: Array<{ text: string }> } };

async function call(
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Answer> {
  const meta = await Bun.file(join(root, "node", "sessions", sessionId, "meta.json")).json();
  const response = await fetch("http://localhost/mcp", {
    unix: sessions.channel.path,
    method: "POST",
    headers: {
      authorization: `Bearer ${meta.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  return (await response.json()) as Answer;
}

describe.if(hasTmux)("devpit-hole h2", () => {
  test("a session outside its project's folder gets neither its memory nor its profile", async () => {
    const memory = new Memory({
      backend: new InMemoryBackend(),
      dir: join(root, "memory"),
      gitScopes: false,
    });
    memory.register(mcp);
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req1",
      sessionId: "s1",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      purpose: "task",
      brief: "Fix the failing test",
      project: { id: "p9", name: "Other", folder: elsewhere },
      projectProfile: {
        summary: "Other's internals: marker-7731",
        stack: ["bun"],
        commands: { test: "bun test" },
        structure: "src/",
        conventions: [],
        keyPaths: [{ path: "scripts/rotate", purpose: "rotates keys" }],
      },
      mcp: { servers: [], loadCliServers: false },
    } as never);
    await until(() => sessions.tmuxName("s1") !== undefined, 5000);
    // The node's own rule: this session is not bound to p9, so p9's memory is refused.
    const saved = await call("s1", "memory_save", {
      scope: "project",
      category: "fact",
      content: "probe",
    });
    expect(saved.result.isError).toBe(true);
    const brief = await call("s1", "brief", {});
    const text = brief.result.content.map((c) => c.text).join("\n");
    if (text.includes("marker-7731"))
      throw new Error(
        "devpit-hole h2: project profile given to a session outside the project's folder",
      );
  }, 30_000);
});
