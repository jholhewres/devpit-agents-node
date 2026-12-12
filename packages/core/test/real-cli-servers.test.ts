import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  CliServers,
  ConnectionRelay,
  childEnv,
  claudeTurnArgs,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpServer,
  nodePaths,
  ownServers,
  parseStreamLine,
  SecretStore,
  Sessions,
  silentLogger,
  Tmux,
  tmuxSocketFor,
  writePrivateFile,
} from "@devpit/node-core";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { eventually, FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * The real Claude Code does without the MCP servers switched off for an agent,
 * and no config of the operator's changes. The turn runs under the operator's
 * own profile and prints how many servers it has, never which; the session runs
 * under a throwaway one, not logged in. Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1";

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let bin: string;
beforeEach(async () => {
  home = await tempHome("dpn-real-cli-");
  root = await realpath(home.home);
  bin = (await detectClaude()).path ?? "";
});
afterEach(() => home.cleanup());

/** What the operator set, of `.claude.json` only its servers: the CLI keeps counters of its own there. */
async function configHash(configDir: string, state: string, folder?: string): Promise<string> {
  const hash = createHash("sha256");
  for (const path of [
    join(configDir, "settings.json"),
    join(configDir, "settings.local.json"),
    ...(folder ? [join(folder, ".mcp.json"), join(folder, ".claude", "settings.json")] : []),
  ])
    hash.update((await Bun.file(path).exists()) ? await Bun.file(path).text() : "none");
  const { mcpServers, projects } = await Bun.file(state).json();
  const perFolder = Object.entries(projects ?? {}).flatMap(([path, each]) => {
    const set = each as Record<string, unknown>;
    const kept = [set.mcpServers, set.enabledMcpjsonServers, set.disabledMcpjsonServers];
    return kept.some((v) => v && Object.keys(v).length) ? [[path, kept]] : [];
  });
  return hash.update(JSON.stringify([mcpServers, perFolder])).digest("hex");
}

test.if(enabled)(
  "a turn starts none of the operator's servers switched off, nor one they hid",
  async () => {
    const env = childEnv();
    const configDir = env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
    const state = join(env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
    const before = await configHash(configDir, state);
    const own = new CliServers({ bin: () => bin, env });
    const found = await own.look();
    const servers = found?.servers ?? [];
    const of = (scope: string) => servers.filter((s) => s.scope === scope).length;
    console.log(
      `user ${of("user")}, plugin ${of("plugin")}, account ${of("account")}, hidden ${found?.hidden?.length}`,
    );
    expect(servers.length).toBeGreaterThan(0);
    const { settings, strict, expected } = await ownServers({
      off: servers.map((s) => s.name),
      given: [],
      unasked: ["devpit"],
      own,
      logger: silentLogger,
      of: {},
    });
    expect({ strict, expected }).toEqual({ strict: false, expected: [] });
    const file = async (name: string, value: object) => {
      await writePrivateFile(join(root, name), JSON.stringify(value));
      return join(root, name);
    };
    const cmd = claudeTurnArgs({
      bin,
      configPath: await file("mcp.json", { mcpServers: {} }),
      strict: false,
      settingsPath: await file("settings.json", settings),
      allowedServers: [],
      promptPath: await file("prompt", {}),
      model: "haiku",
    });
    const run = Bun.spawn(cmd, { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    run.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: "Say ok." } })}\n`,
    );
    await run.stdin.end();
    const items = (await new Response(run.stdout).text()).split("\n").flatMap(parseStreamLine);
    expect(items.some((item) => item.kind === "setup")).toBe(true);
    expect(items.flatMap((item) => (item.kind === "mcp" ? item.servers : []))).toEqual([]);
    expect(await configHash(configDir, state)).toBe(before);
  },
  180_000,
);

test.if(enabled && Bun.which("tmux") !== null)(
  "a session starts the operator's servers but the one switched off, in their config as it was",
  async () => {
    const [profile, work, marks] = ["profile", "work", "marks"].map((name) => join(root, name)) as [
      string,
      string,
      string,
    ];
    for (const dir of [profile, work, marks]) await mkdir(dir);
    const script = join(root, "server.sh");
    await writePrivateFile(script, `#!/bin/sh\n: > "${marks}/$1"\nexec cat > /dev/null\n`);
    await chmod(script, 0o700);
    const server = (name: string) => ({ type: "stdio", command: script, args: [name] });
    const state = join(profile, ".claude.json");
    await writePrivateFile(
      state,
      JSON.stringify({
        hasCompletedOnboarding: true,
        theme: "dark",
        mcpServers: {
          kept: server("kept"),
          "switched off": server("off"),
          composio: server("theirs"),
        },
        projects: { [work]: { hasTrustDialogAccepted: true } },
      }),
    );
    await writePrivateFile(join(profile, "settings.json"), JSON.stringify({ theme: "dark" }));
    const before = await configHash(profile, state, work);

    const cloud = new FakeCloud();
    const paths = nodePaths(join(root, "node"));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: profile };
    const node = new DevpitNode({
      paths,
      credentials: {
        nodeId: "n1",
        accountId: "acc1",
        token: "t".repeat(43),
        cloud: cloud.url,
        pairedAt: "x",
      },
      url: cloud.url,
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      defaultName: "test",
      detect: async () => ({ clis: [], tmux: { installed: true } }),
    });
    await node.allowList.add(work);
    const relay = cloud.url.replace(/^ws(.*)\/node$/, "http$1");
    const mcp = new McpServer({
      forward: forwardThrough(node.connection),
      version: "0.1.0",
      connections: new ConnectionRelay({
        cloud: relay,
        version: "0.1.0",
        permit: async () => ({ ok: false, message: "no" }),
        logger: silentLogger,
      }),
    });
    mcp.start();
    const tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
    const main = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;
    const sessions = new Sessions({
      node,
      mcp,
      tmux,
      secrets: new SecretStore(paths.secrets),
      sessionsDir: paths.sessions,
      permissions: new PermissionPolicy(paths.permissions),
      accountId: "acc1",
      nodeId: "n1",
      claudeBin: () => bin,
      cliServers: new CliServers({ bin: () => bin, env: childEnv(env) }),
      hookCommand: [process.execPath, main, "hook"],
      proxyCommand: [process.execPath, main, "mcp-proxy"],
      env,
    });
    const started = (name: string) => Bun.file(join(marks, name)).exists();
    try {
      await node.start();
      await until(() => node.connection.online);
      cloud.send({
        v: 1,
        type: "session.start",
        id: "req1",
        sessionId: "real1",
        agentId: "tech1",
        taskId: "task1",
        folder: work,
        cli: "claude",
        purpose: "task",
        brief: "Nothing to do.",
        mcp: { servers: [], loadCliServers: false, cliServersOff: ["switched off"] },
        connections: [
          { name: "composio", url: `${relay}/relay/connections/composio`, token: "t".repeat(20) },
        ],
      });
      await eventually(() => started("kept"), 60_000).catch(async (error) => {
        console.log((await tmux.capture("dp-real1", 60).catch(() => [])).join("\n"));
        throw error;
      });
      // They are started together: what is to come has come by now.
      await Bun.sleep(3000);
      expect(await started("off")).toBe(false);
      // A connection's server takes the place of the operator's own of its name.
      expect(await started("theirs")).toBe(false);
      expect(await configHash(profile, state, work)).toBe(before);
    } finally {
      for (const name of await tmux.list()) await tmux.kill(name);
      await sessions.detach();
      mcp.stop();
      await node.stop();
      cloud.stop();
    }
  },
  120_000,
);
