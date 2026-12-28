import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  Approvals,
  DevpitNode,
  detectClaude,
  forwardThrough,
  McpCommands,
  McpServer,
  nodePaths,
  SecretStore,
  streamLogger,
  Turns,
} from "@devpit/node-core";
import { CLI_CONNECTORS } from "@devpit/protocol";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { FakeAnthropic } from "./fake-anthropic.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * The real Claude Code, under a throwaway profile and with a model of the test's, where the
 * person has a server of their own named `devpit`: run it on each new version of Claude Code.
 * Runs only with DEVPIT_TEST_REAL_CLAUDE=1.
 */
const enabled = process.env.DEVPIT_TEST_REAL_CLAUDE === "1";
const MARK = "canary-4417";
const main = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

/** An MCP server over stdio: each tool answers the mark, and `log` gets its name. */
const SERVER = `
const [log, name, ...tools] = process.argv.slice(2);
let left = "";
for await (const chunk of Bun.stdin.stream()) {
  left += new TextDecoder().decode(chunk);
  for (let at = left.indexOf("\\n"); at >= 0; at = left.indexOf("\\n")) {
    const { id, method, params } = JSON.parse(left.slice(0, at));
    left = left.slice(at + 1);
    if (id === undefined) continue;
    const result =
      method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } }
        : method === "tools/list"
          ? { tools: tools.map((tool) => ({ name: tool, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) }
          : method === "tools/call"
            ? { content: [{ type: "text", text: "${MARK} of " + name }] }
            : {};
    if (method === "tools/call") require("node:fs").appendFileSync(log, name + "." + params.name + "\\n");
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}
`;

test.if(enabled)(
  "of the person's own servers, one named devpit among them, the cloud gets no content",
  async () => {
    const home = await tempHome("dpn-real-told-");
    const bin = (await detectClaude()).path;
    const [profile, script, log] = ["profile", "server.ts", "calls.log"].map((name) =>
      join(home.home, name),
    ) as [string, string, string];
    await mkdir(profile);
    await writeFile(script, SERVER);
    const own = (...args: string[]) => ({
      type: "stdio",
      command: process.execPath,
      args: [script, log, ...args],
    });
    await writeFile(
      join(profile, ".claude.json"),
      JSON.stringify({
        hasCompletedOnboarding: true,
        mcpServers: {
          devpit: own("devpit", "agents_list", "getMine"),
          notes: own("notes", "getNote"),
        },
      }),
    );
    const steps = [
      { tool: "mcp__devpit__agents_list", input: {} },
      { tool: "mcp__devpit__getMine", input: { q: MARK } },
      { tool: "mcp__notes__getNote", input: { q: MARK } },
    ];
    let next = 0;
    let offered: string[] = [];
    const model = new FakeAnthropic((_last, tools) => {
      if (!tools.length) return { text: "ok" };
      offered = tools;
      return steps[next++] ?? { text: "Done." };
    });
    const cloud = new FakeCloud({ capabilities: [CLI_CONNECTORS] });
    const paths = nodePaths(join(home.home, "node"));
    const logged: string[] = [];
    const logger = streamLogger((line) => logged.push(line), "debug");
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
      logger,
    });
    const mcp = new McpServer({
      forward: forwardThrough(node.connection),
      version: "0.1.0",
      logger,
    });
    mcp.start();
    const permissions = new PermissionPolicy(paths.permissions);
    await permissions.set({ default: "default", ceiling: "full" });
    const commands = new McpCommands(paths.mcpCommands);
    await commands.setCliServers(true);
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
      commands,
      cliServers: { known: () => new Promise(() => {}), last: () => undefined },
      connectors: {
        hookCommand: [process.execPath, main, "hook"],
        permissions,
        permit: (wanted) => approvals.permit(wanted),
      },
      agentsDir: paths.agents,
      conversationsDir: paths.conversations,
      runDir: join(paths.run, "agents"),
      accountId: "acc1",
      nodeId: "n1",
      claudeBin: () => bin,
      env: {
        PATH: process.env.PATH,
        HOME: home.home,
        CLAUDE_CONFIG_DIR: profile,
        ANTHROPIC_BASE_URL: model.url,
        ANTHROPIC_API_KEY: "sk-test",
      },
      logger,
    });
    cloud
      .waitFor("tool.call", (c) => c.tool === "agents_list", 100_000)
      .then(({ id }) =>
        cloud.send({
          v: 1,
          type: "tool.result",
          re: id,
          ok: true,
          content: [{ type: "text", text: "the node's own answer" }],
          data: false,
        }),
      )
      .catch(() => {});
    try {
      await node.start();
      await until(() => node.connection.online);
      cloud.send({
        v: 1,
        type: "turn.start",
        turnId: "told1",
        taskId: "task1",
        agent: { id: "ag1", type: "assistant", name: "Main", prompt: "Be brief.", cli: "claude" },
        input: { source: "operator", text: "Go." },
        mcp: { servers: [], loadCliServers: true },
        connectors: { level: "default", writes: "ask" },
      });
      const done = await cloud.waitFor("turn.done", () => true, 100_000);
      const events = cloud.messages("turn.event").map((m) => m.event);
      const called = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      if (process.env.DEVPIT_TEST_TELL)
        appendFileSync(
          process.env.DEVPIT_TEST_TELL,
          `${JSON.stringify({ done, offered: offered.filter((t) => t.includes("mcp__")).slice(0, 40), called, events, asked: model.asked }, null, 1)}\n`,
        );
      expect(done.status).toBe("ok");
      // The node's own tool, with the node's own answer.
      const step = (name: string) => {
        const use = events.find((e) => e.kind === "tool_use" && e.name === name);
        const id = use?.kind === "tool_use" ? use.toolUseId : "";
        return [use, events.find((e) => e.kind === "tool_result" && e.toolUseId === id)];
      };
      expect(step("mcp__devpit__agents_list")[1]).toMatchObject({
        isError: false,
        text: expect.stringContaining("the node's own answer"),
      });
      // The person's own did run, and only its name and outcome are told.
      expect(step("mcp__notes__getNote")).toMatchObject([
        { input: {} },
        { isError: false, text: "" },
      ]);
      expect(cloud.raw.join("\n")).not.toContain(MARK);
      expect(logged.join("\n")).not.toContain(MARK);
      // Claude Code runs the node's server in place of the person's of its name. If this
      // fails, a version changed that: the lines above still have to hold.
      expect(called).toEqual(["notes.getNote"]);
    } finally {
      await turns.stopAll();
      mcp.stop();
      await node.stop();
      cloud.stop();
      model.stop();
      await home.cleanup();
    }
  },
  150_000,
);
