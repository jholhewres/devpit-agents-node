import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  CliServers,
  cliServers,
  DevpitNode,
  leaveOut,
  nodePaths,
  parseServers,
  parseStreamLine,
  toolPrefix,
  withoutServers,
} from "@devpit/node-core";
import { mcpState } from "@devpit/protocol";
import { FakeCloud, sleep, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

const PRINTED = `Checking MCP server health…

claude.ai Team Mail: https://mail.example/mcp?key=secret-1 - ! Needs authentication
plugin:docs:search: npx -y docs --token secret-2 - ✔ Connected
github: https://gh.example/mcp (HTTP) - ✘ Failed to connect — secret-3 (HTTP) - x
old: http://127.0.0.1:9/a: b - c (SSE) - ✔ Connected
my server: /opt/run secret-4 - - Not checked (folder not trusted)
`;

describe("the CLI's own MCP servers", () => {
  test("only names, transport and origin are kept of what the CLI prints", () => {
    const servers = parseServers(PRINTED);
    expect(servers).toEqual([
      { name: "claude.ai Team Mail", transport: "http", scope: "account" },
      { name: "plugin:docs:search", transport: "stdio", scope: "plugin" },
      { name: "github", transport: "http", scope: "user" },
      { name: "old", transport: "sse", scope: "user" },
      { name: "my server", transport: "stdio", scope: "user" },
    ]);
    expect(JSON.stringify(servers)).not.toContain("secret");
    const state = { v: 1, type: "mcp.state", cli: "claude", allowed: false, servers };
    expect(mcpState.safeParse(state).success).toBe(true);
  });

  test("none is an empty list; what is no list, or a failure, says nothing", async () => {
    expect(parseServers("No MCP servers configured. Use `claude mcp add` to add one.")).toEqual([]);
    expect(parseServers("error: something else")).toBeUndefined();
    expect(parseServers("")).toBeUndefined();
    const ran: unknown[] = [];
    const answers = (code: number) => async (cmd: string[], options?: { cwd?: string }) => {
      ran.push([cmd, options?.cwd]);
      return { code, stdout: "No MCP servers configured.", stderr: "", timedOut: false };
    };
    expect(await cliServers("claude", { env: {}, exec: answers(1) })).toBeUndefined();
    expect(await cliServers("claude", { env: {}, exec: answers(0) })).toEqual({
      servers: [],
      hidden: [],
    });
    // Where no folder above is trusted: there the CLI starts no server to check it.
    expect(ran).toEqual(Array(2).fill([["claude", "mcp", "list"], "/"]));
  });

  /** A CLI with servers `a` and `b`, where `a` hides `plugin:x:a`, which hides `plugin:y:a`. */
  const hiding = (keeps = true) => {
    const calls: string[][] = [];
    const exec = async (cmd: string[]) => {
      calls.push(cmd);
      const at = cmd.indexOf("--settings");
      const denied: string[] =
        at > 0 && keeps
          ? JSON.parse(cmd[at + 1] as string).deniedMcpServers.map(
              (s: { serverName: string }) => s.serverName,
            )
          : [];
      const same = ["a", "plugin:x:a", "plugin:y:a"].filter((name) => !denied.includes(name));
      const names = [...same.slice(0, 1), ...["b"].filter((name) => !denied.includes(name))];
      const stdout = names.map((name) => `${name}: run - ok`).join("\n") || "No MCP servers";
      return { code: 0, stdout, stderr: "", timedOut: false };
    };
    return { calls, exec };
  };

  test("what the CLI keeps back, as the same as a listed one, is learned too", async () => {
    const cli = hiding();
    const found = await cliServers("claude", { env: {}, exec: cli.exec });
    expect(found?.servers.map((s) => s.name)).toEqual(["a", "b"]);
    expect(found?.hidden).toEqual(["plugin:x:a", "plugin:y:a"]);
    // A CLI that does not keep to the setting cannot be told what to leave out.
    const other = await cliServers("claude", { env: {}, exec: hiding(false).exec });
    expect(other?.servers).toHaveLength(2);
    expect(other?.hidden).toBeUndefined();
  });

  test("the CLI is asked once for all who want to know, and again when it failed", async () => {
    const cli = hiding();
    let bin: string | undefined;
    const own = new CliServers({ bin: () => bin, env: {}, exec: cli.exec });
    expect(await own.hidden()).toBeUndefined();
    bin = "claude";
    const [first] = await Promise.all([own.hidden(), own.look(), own.hidden()]);
    expect(first).toEqual(["plugin:x:a", "plugin:y:a"]);
    const asked = cli.calls.length;
    await own.look();
    await own.hidden();
    expect(cli.calls).toHaveLength(asked);
  });

  test("abuse case: a server switched off does not come back as what it hid", async () => {
    const own = { hidden: async () => ["plugin:x:a"] };
    expect(await leaveOut(["a"], ["devpit"], own)).toEqual({
      settings: { deniedMcpServers: [{ serverName: "a" }, { serverName: "plugin:x:a" }] },
      strict: false,
    });
    // Not known which: then none of the CLI's own is loaded.
    expect((await leaveOut(["a"], [], { hidden: async () => undefined })).strict).toBe(true);
    expect((await leaveOut(["a"], [], undefined)).strict).toBe(true);
    // With nothing switched off there is nothing to ask.
    expect(await leaveOut([], [], undefined)).toEqual({ settings: {}, strict: false });
  });

  test("abuse case: a name the wire refuses is left out", () => {
    expect(
      parseServers(`${"x".repeat(129)}: run - ok\na\u0007b: run - ok\nfine: run - ok`),
    ).toEqual([{ name: "fine", transport: "stdio", scope: "user" }]);
  });

  test("abuse case: leaving servers out never takes one the node gives the process", () => {
    const given = ["devpit", "composio", "docs"];
    expect(withoutServers(["github", "Devpit", "composio", "my server"], given)).toEqual({
      deniedMcpServers: [{ serverName: "github" }, { serverName: "my server" }],
    });
    expect(withoutServers(["devpit"], given)).toEqual({});
    expect(withoutServers(undefined, given)).toEqual({});
  });

  test("a turn's start says which servers it has, how they are and their tools", () => {
    expect(toolPrefix("claude.ai Team  Mail")).toBe("mcp__claude_ai_Team_Mail__");
    expect(toolPrefix("plugin:docs:search")).toBe("mcp__plugin_docs_search__");
    const init = {
      type: "system",
      subtype: "init",
      session_id: "c1",
      tools: ["mcp__devpit__ask", "mcp__plugin_docs_search__find", "mcp__gone__x", "Bash"],
      mcp_servers: [
        { name: "devpit", status: "connected", source: "dynamic" },
        { name: "plugin:docs:search", status: "connected" },
        { name: "claude.ai Team Mail", status: "needs-auth" },
        { name: "odd", status: "something new" },
      ],
    };
    const [first] = parseStreamLine(JSON.stringify(init));
    expect(first).toEqual({
      kind: "event",
      event: {
        kind: "init",
        cliSessionId: "c1",
        mcp: [
          { name: "devpit", status: "connected", tools: ["ask"] },
          { name: "plugin:docs:search", status: "connected", tools: ["find"] },
          { name: "claude.ai Team Mail", status: "needs_auth", tools: [] },
        ],
      },
    });
  });

  test("abuse case: however many tools there are, a start still fits the wire", () => {
    const tools = Array.from({ length: 3000 }, (_, i) => `mcp__s${i % 3}__${"t".repeat(200)}${i}`);
    const mcp_servers = [0, 1, 2].map((i) => ({ name: `s${i}`, status: "connected" }));
    const line = JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "c",
      tools,
      mcp_servers,
    });
    const [first] = parseStreamLine(line);
    if (first?.kind !== "event" || first.event.kind !== "init") throw new Error("no init");
    expect(first.event.mcp?.flatMap((s) => s.tools)).toHaveLength(512);
  });

  test("the web is told on each connection, and of a change only", async () => {
    const home = await tempHome();
    const cloud = new FakeCloud();
    const node = new DevpitNode({
      paths: nodePaths(join(home.home, "node")),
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
      defaultName: "studio",
      detect: async () => ({ clis: [], tmux: { installed: true } }),
      backoff: { baseMs: 20, maxMs: 50 },
    });
    const said = () => cloud.messages("mcp.state");
    try {
      const servers = Array.from({ length: 80 }, (_, i) => ({
        name: `s${i}`,
        transport: "stdio" as const,
        scope: "user" as const,
      }));
      node.noteCliServers({ cli: "claude", allowed: false, servers });
      await node.start();
      await until(() => said().length === 1);
      expect(said()[0]).toMatchObject({ allowed: false, servers: servers.slice(0, 64) });
      node.noteCliServers({ cli: "claude", allowed: false, servers: [...servers] });
      node.noteCliServers({ cli: "claude", allowed: true, servers });
      await until(() => said().length === 2);
      expect(said()[1]?.allowed).toBe(true);
      cloud.dropAll();
      await until(() => said().length === 3);
      await sleep(50);
      expect(said()).toHaveLength(3);
    } finally {
      await node.stop();
      cloud.stop();
      await home.cleanup();
    }
  });
});
