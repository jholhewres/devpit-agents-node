import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ClosedSessions,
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
import { FakeCloud, sleep, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * The permission prompts of the operator's real Claude Code (its own login), as
 * its version draws them: the operator must read in the web which command each
 * one is about. Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1" && Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
/** The session called the devpit `brief` tool: its MCP reached the node through the proxy. */
let _briefCalled = false;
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
    if (call.tool === "brief" && call.identity.sessionId === "real1") _briefCalled = true;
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

const COMMANDS = [
  "date -u > one.txt",
  "cat > two.sh <<'EOF'\n#!/bin/bash\n\nif true; then\n  echo \"two\" | tr a-z A-Z\nfi\nEOF\nbash two.sh | tee two.txt",
  `printf '%s\\n' ${Array.from({ length: 45 }, (_, i) => `word${i}`).join(" ")} > three.txt`,
  `cat > four.txt <<'EOF'\n${Array.from({ length: 70 }, (_, i) => `line ${i}`).join("\n")}\nEOF`,
];

test.if(enabled)(
  "each prompt is told with its own command, however it is drawn",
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
      permission: "ask",
      brief: `Run these four commands with the Bash tool, one call each, one after the other, each exactly as it is written. Use no other tool and do not ask.\n\n${COMMANDS.map((c, i) => `${i + 1}.\n\`\`\`sh\n${c}\n\`\`\``).join("\n\n")}`,
      mcp: { servers: [], loadCliServers: false },
    });
    type Ask = { id: string; action?: { summary: string } };
    const asks = () => [
      ...new Map(
        cloud
          .messages("session.state")
          .flatMap((m) => (m.ask ? [m.ask as Ask] : []))
          .map((ask) => [ask.id, ask]),
      ).values(),
    ];
    const told: string[] = [];
    for (const command of COMMANDS) {
      await until(() => asks().length > told.length, 90_000);
      // A request may reach the node a moment after its dialog.
      await sleep(1500);
      const ask = asks().at(-1) as Ask;
      if (process.env.SHOW) console.log((await tmux.screen("dp-real1")).join("\n"));
      told.push(ask.action?.summary ?? "");
      expect(told.at(-1)).toBe(command.replace(/\s+/g, " ").trim().slice(0, 480));
      // Opening its page in the web gives the terminal another size, and the prompt is drawn anew.
      await tmux.resize("dp-real1", 90, 30);
      await sleep(7000);
      if (process.env.SHOW) console.log((await tmux.screen("dp-real1")).join("\n"));
      expect(asks()).toHaveLength(told.length);
      await tmux.resize("dp-real1", 200, 50);
      cloud.send({
        v: 1,
        type: "session.answer",
        sessionId: "real1",
        askId: ask.id,
        choice: "yes",
        by: { kind: "operator" },
      });
    }
  },
  300_000,
);
