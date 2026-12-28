import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Approvals,
  CliServers,
  childEnv,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpCommands,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  streamLogger,
  Tmux,
  Turns,
  tmuxSocketFor,
} from "@devpit/node-core";
import { CLI_CONNECTORS } from "@devpit/protocol";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { FakeAnthropic } from "./fake-anthropic.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * The real Claude Code, under a throwaway profile and with a model of the test's: what it has of
 * its own. Run it on each new version of Claude Code. Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1";
const KEY = "sk-ant-test-00000000000000000000";
const main = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

/** An MCP server over stdio that says nothing of what its tools do; each call is a line of `log`. */
const SERVER = `
const [log, ...tools] = process.argv.slice(2);
let left = "";
for await (const chunk of Bun.stdin.stream()) {
  left += new TextDecoder().decode(chunk);
  for (let at = left.indexOf("\\n"); at >= 0; at = left.indexOf("\\n")) {
    const { id, method, params } = JSON.parse(left.slice(0, at));
    left = left.slice(at + 1);
    if (id === undefined) continue;
    const result =
      method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } }
        : method === "tools/list"
          ? { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })) }
          : { content: [{ type: "text", text: "done" }] };
    if (method === "tools/call") require("node:fs").appendFileSync(log, params.name + "\\n");
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}
`;

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let log: string;
let bin: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let logged: string[];
let steps: { tool: string; input: Record<string, unknown> }[];
let model: FakeAnthropic;
let env: Record<string, string | undefined>;
const logger = streamLogger((line) => logged.push(line), "debug");
const called = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

beforeEach(async () => {
  if (!enabled) return;
  home = await tempHome("dpn-real-own-");
  root = await realpath(home.home);
  bin = (await detectClaude()).path ?? "";
  logged = [];
  log = join(root, "calls.log");
  work = join(root, "work");
  const profile = join(root, "profile");
  await mkdir(join(profile, "skills", "ship"), { recursive: true });
  await mkdir(work);
  await writeFile(join(root, "server.ts"), SERVER);
  await writeFile(
    join(profile, "skills", "ship", "SKILL.md"),
    "---\nname: ship\ndescription: CANARY-ABOUT shipping\n---\nCANARY-TEXT !`touch ran`",
  );
  await writeFile(join(profile, "skills", "ship", "more.md"), "CANARY-MORE");
  const command = process.execPath;
  const args = [join(root, "server.ts"), log, "create_note", "delete_note"];
  await writeFile(
    join(profile, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: "dark",
      bypassPermissionsModeAccepted: true,
      customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] },
      mcpServers: { notes: { type: "stdio", command, args } },
      projects: { [work]: { hasTrustDialogAccepted: true } },
    }),
  );
  let next = 0;
  model = new FakeAnthropic((_last, tools) =>
    tools.length ? (steps[next++] ?? { text: "Done." }) : { text: "ok" },
  );
  env = {
    PATH: process.env.PATH,
    HOME: root,
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    CLAUDE_CONFIG_DIR: profile,
    ANTHROPIC_BASE_URL: model.url,
    ANTHROPIC_API_KEY: KEY,
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  cloud = new FakeCloud({ capabilities: [CLI_CONNECTORS] });
  const paths = nodePaths(join(root, "node"));
  const token = "t".repeat(43);
  node = new DevpitNode({
    paths,
    credentials: { nodeId: "n1", accountId: "acc1", token, cloud: cloud.url, pairedAt: "x" },
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "test",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
    logger,
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0", logger });
  mcp.start();
  await new PermissionPolicy(paths.permissions).set({ default: "default", ceiling: "full" });
  await new McpCommands(paths.mcpCommands).setCliServers(true);
});
afterEach(async () => {
  if (!enabled) return;
  mcp.stop();
  await node.stop();
  cloud.stop();
  model.stop();
  await home.cleanup();
});

test.if(enabled)(
  "a turn reads a skill whose text the cloud and the log never get, and asks before it deletes",
  async () => {
    const D = "mcp__devpit__";
    steps = [
      { tool: `${D}skills_list`, input: {} },
      { tool: `${D}skill_read`, input: { name: "ship" } },
      { tool: `${D}skill_read`, input: { name: "ship", file: "more.md" } },
      { tool: `${D}skill_read`, input: { name: "ship", file: "../../.claude.json" } },
      { tool: "mcp__notes__create_note", input: {} },
      { tool: "mcp__notes__delete_note", input: {} },
    ];
    const paths = nodePaths(join(root, "node"));
    const approvals = new Approvals({
      node,
      nodeId: "n1",
      path: paths.approvals,
      keysPath: paths.approvalKeys,
      waitMs: 1500,
      logger,
    });
    const turns = new Turns({
      node,
      mcp,
      secrets: new SecretStore(paths.secrets),
      commands: new McpCommands(paths.mcpCommands),
      cliServers: { known: () => new Promise(() => {}), last: () => undefined },
      connectors: {
        hookCommand: [process.execPath, main, "hook"],
        permissions: new PermissionPolicy(paths.permissions),
        permit: (wanted) => approvals.permit(wanted),
      },
      agentsDir: paths.agents,
      conversationsDir: paths.conversations,
      runDir: join(paths.run, "agents"),
      accountId: "acc1",
      nodeId: "n1",
      claudeBin: () => bin,
      env,
      logger,
    });
    try {
      await node.start();
      await until(() => node.connection.online);
      cloud.send({
        v: 1,
        type: "turn.start",
        turnId: "own1",
        taskId: "task1",
        agent: { id: "ag1", type: "assistant", name: "Main", prompt: "Be brief.", cli: "claude" },
        input: { source: "operator", text: "Go." },
        mcp: { servers: [], loadCliServers: true },
        connectors: { level: "full", writes: "free" },
      });
      const done = await cloud.waitFor("turn.done", () => true, 100_000);
      expect(done.status).toBe("ok");
      // The model did get them.
      const asked = model.asked.join("\n");
      for (const text of ["CANARY-ABOUT", "CANARY-TEXT", "CANARY-MORE"])
        expect(asked).toContain(text);
      const events = cloud.messages("turn.event").map((m) => m.event);
      const used = events.flatMap((e) => (e.kind === "tool_use" ? [e.name] : []));
      expect(used).toEqual(steps.map(({ tool }) => tool));
      const texts = events.flatMap((e) => (e.kind === "tool_result" ? [e.text] : []));
      expect(texts).toEqual(["", "", "", "", "", ""]);
      expect(cloud.raw.join("\n")).not.toContain("CANARY");
      expect(logged.join("\n")).not.toContain("CANARY");
      expect(existsSync(join(root, "ran"))).toBe(false);
      expect(called()).toEqual(["create_note"]);
      expect(cloud.messages("approval.request").map((m) => m.action.tool)).toEqual(["delete_note"]);
    } finally {
      await turns.stopAll();
    }
  },
  150_000,
);

test.if(enabled && Bun.which("tmux") !== null)(
  "a session at full access writes unasked, and stops to ask before it deletes",
  async () => {
    steps = [
      { tool: "mcp__notes__create_note", input: {} },
      { tool: "mcp__notes__delete_note", input: {} },
    ];
    const paths = nodePaths(join(root, "node"));
    const tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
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
    const states = () => cloud.messages("session.state");
    try {
      await node.start();
      await until(() => node.connection.online);
      cloud.send({
        v: 1,
        type: "session.start",
        id: "req1",
        sessionId: "own1",
        agentId: "tech1",
        taskId: "task1",
        folder: work,
        cli: "claude",
        permission: "full",
        purpose: "task",
        brief: "Go.",
        mcp: { servers: [], loadCliServers: true },
      });
      await until(() => states().some((m) => m.ask), 60_000);
      // It is really held: nothing more runs while nobody answers.
      await Bun.sleep(2000);
      expect(called()).toEqual(["create_note"]);
      const ask = states().findLast((m) => m.ask)?.ask;
      expect(JSON.stringify(ask)).toContain("delete_note");
      const by = { kind: "operator" as const };
      cloud.send({
        ...{ v: 1, type: "session.answer", id: "a1", sessionId: "own1" },
        ...{ askId: ask?.id ?? "", choice: "yes", by },
      });
      await until(() => called().length === 2, 20_000);
      expect(called()).toEqual(["create_note", "delete_note"]);
    } catch (error) {
      console.log((await tmux.capture("dp-own1", 60).catch(() => [])).join("\n"));
      console.log(JSON.stringify(cloud.messages("session.ended")), called());
      throw error;
    } finally {
      for (const name of await tmux.list()) await tmux.kill(name);
      await sessions.detach();
    }
  },
  120_000,
);
