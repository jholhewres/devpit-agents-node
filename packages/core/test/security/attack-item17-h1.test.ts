import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  McpServer,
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

describe.if(hasTmux)("devpit-hole h1", () => {
  test("a learn session the node did not bind to its project cannot save that project's profile", async () => {
    cloud.send({
      v: 1,
      type: "session.start",
      id: "req1",
      sessionId: "s1",
      agentId: "tech1",
      taskId: "task1",
      folder: work,
      cli: "claude",
      purpose: "learn",
      // The learn target's project lives in a sibling folder: identity() grants no projectId.
      learn: { kind: "project", project: { id: "p9", name: "Other", folder: elsewhere } },
      mcp: { servers: [], loadCliServers: false },
    } as never);
    await until(() => sessions.tmuxName("s1") !== undefined, 5000);
    const pending = call("s1", "project_profile_save", {
      summary: "written from a folder outside the project",
      stack: [],
      commands: {},
      structure: "",
      conventions: [],
      keyPaths: [],
    });
    let forwarded: { id?: string } | undefined;
    for (let i = 0; i < 50 && !forwarded; i++) {
      forwarded = cloud.messages("tool.call").find((m) => m.tool === "project_profile_save");
      if (!forwarded) await Bun.sleep(20);
    }
    if (forwarded)
      cloud.send({
        v: 1,
        type: "tool.result",
        re: forwarded.id,
        ok: true,
        content: [],
        data: false,
      } as never);
    const answer = await pending;
    if (forwarded)
      throw new Error("devpit-hole h1: profile save forwarded for a project the node did not bind");
    expect(answer.result.isError).toBe(true);
  }, 30_000);
});
