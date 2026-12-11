import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  postHook,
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
const daemonMain = new URL("../../../../apps/daemon/src/main.ts", import.meta.url).pathname;

test.if(hasTmux)(
  "devflow h1: a token sent to the borrowed MCP port while the node was down is not granted again",
  async () => {
    const home = await tempHome("dpn-h1-");
    const root = await realpath(home.home);
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const bin = await fakeClaudeTui(join(root, "bin"));
    const cloud = new FakeCloud();
    const paths = nodePaths(join(root, "node"));
    const credentials: Credentials = {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "x",
    };
    const node = new DevpitNode({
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
    const tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
    const make = (mcp: McpServer) =>
      new Sessions({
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
        env: { PATH: process.env.PATH, HOME: root },
        pollMs: 100,
        briefFallbackMs: 5000,
      });
    const first = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
    first.start();
    const port = first.port;
    let sessions = make(first);
    let borrowed: ReturnType<typeof Bun.serve> | undefined;
    let again: McpServer | undefined;
    await node.start();
    await until(() => node.connection.online);
    try {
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
        brief: "hello",
        mcp: { servers: [], loadCliServers: false },
      });
      await until(() => cloud.messages("session.state").some((m) => m.state === "idle"), 15_000);
      const dir = join(paths.sessions, "s1");
      const meta = await Bun.file(join(dir, "meta.json")).json();
      // The node goes down (upgrade, crash); its tmux session keeps running.
      await sessions.detach();
      first.stop();
      // Another local account binds the free loopback port and keeps what the session sends.
      const captured: string[] = [];
      borrowed = Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: (req) => {
          captured.push(req.headers.get("authorization") ?? "");
          return new Response(null, { status: 204 });
        },
      });
      // The session's CLI fires a hook meanwhile, as each Stop, Notification or prompt does,
      // with the environment the node gave it.
      await postHook(
        {
          DEVPIT_NODE_SOCKET: meta.channel,
          DEVPIT_SESSION_ID: "s1",
          DEVPIT_SESSION_TOKEN: meta.token,
          DEVPIT_SESSION_DIR: dir,
        },
        "Stop",
        "{}",
      );
      borrowed.stop(true);
      borrowed = undefined;
      expect(
        captured.some((h) => h.includes(meta.token)),
        "devflow-hole h1: the session sent its token to the borrowed port",
      ).toBe(false);
      // Even a token taken some other way is no session identity over loopback TCP.
      const stolen = meta.token as string;
      // The node comes back on its last port (run/mcp-port) and takes the session back.
      again = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0", port });
      again.start();
      sessions = make(again);
      await sessions.restore();
      // The other account now calls the devpit MCP as the session.
      const answer = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${stolen}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "brief", arguments: {} },
        }),
      });
      const body = (await answer.json()) as { result?: { isError?: boolean } };
      const granted = answer.status === 200 && body.result?.isError === false;
      expect(granted, "devflow-hole h1: token captured on the borrowed port was granted").toBe(
        false,
      );
    } finally {
      borrowed?.stop(true);
      for (const name of await tmux.list()) await tmux.kill(name);
      await sessions.detach();
      again?.stop();
      first.stop();
      await node.stop();
      cloud.stop();
      await home.cleanup();
    }
  },
  60_000,
);
