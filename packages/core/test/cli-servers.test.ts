import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  CliServers,
  DevpitNode,
  leftOut,
  nodePaths,
  type OwnServers,
  ownServers,
  parseServers,
  parseStreamLine,
  passesFor,
  silentLogger,
  straysIn,
  toolPrefix,
  withoutServers,
} from "@devpit/node-core";
import { CLI_CONNECTORS, mcpState } from "@devpit/protocol";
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
    const { servers, started } = parseServers(PRINTED) ?? {};
    expect(started).toBe(true);
    expect(servers).toEqual([
      { name: "claude.ai Team Mail", transport: "http", scope: "account", status: "needs_auth" },
      { name: "plugin:docs:search", transport: "stdio", scope: "plugin", status: "connected" },
      { name: "github", transport: "http", scope: "user", status: "failed" },
      { name: "old", transport: "sse", scope: "user", status: "connected" },
      { name: "my server", transport: "stdio", scope: "user" },
    ]);
    expect(JSON.stringify(servers)).not.toContain("secret");
    const state = { v: 1, type: "mcp.state", cli: "claude", allowed: false, servers };
    expect(mcpState.safeParse(state).success).toBe(true);
  });

  test("none is an empty list; what is no list says nothing", () => {
    const none = { servers: [], started: false };
    expect(parseServers("No MCP servers configured. Use `claude mcp add` to add one.")).toEqual(
      none,
    );
    expect(parseServers("error: something else")).toBeUndefined();
    expect(parseServers("")).toBeUndefined();
  });

  test("abuse case: a command printed over lines leaves no part of it as a name", () => {
    const names = (printed: string[]) =>
      parseServers(printed.join("\n"))?.servers.map((s) => s.name);
    const rest = "exec curl -u me:hunter2 -H 'Accept: text' https://x.example - ✔ Connected";
    for (const first of ["mail: bash -c set -e", "mail: sh -c # Mail - > See below"])
      expect(names(["good: run - ✔ Connected", first, rest, "last: run - ✔ Connected"])).toEqual([
        "good",
        "last",
      ]);
    // Nor does a line of one say that there are none.
    const none = ["a: run - ✔ Connected", "b: sh -c :", "No MCP servers - ✔ Connected"];
    expect(names(none)).toEqual(["a"]);
    expect(parseServers(`${"x".repeat(129)}: run - ✔ Connected`)).toBeUndefined();
  });

  /**
   * A CLI with servers `a` and `b`, where `a` hides `plugin:x:a`, which hides
   * `plugin:y:a`; `more` are the ones added since, `status` how each is.
   */
  const fakeCli = (over: { keeps?: boolean; status?: string } = {}) => {
    const cli = { calls: [] as [string[], string | undefined][], more: [] as string[], code: 0 };
    const exec = async (cmd: string[], options?: { cwd?: string }) => {
      cli.calls.push([cmd.slice(1), options?.cwd]);
      const said = (stdout: string) => ({ code: cli.code, stdout, stderr: "", timedOut: false });
      if (cmd[1] === "plugin")
        return said(
          JSON.stringify([
            { id: "x@m", mcpServerNamespace: "x", mcpServers: { a: { env: { K: "secret" } } } },
            { id: "here@m", mcpServerNamespace: "here", mcpServers: { tool: {} } },
            { id: "none@m" },
          ]),
        );
      const at = cmd.indexOf("--settings");
      const denied: string[] =
        at > 0 && over.keeps !== false
          ? JSON.parse(cmd[at + 1] as string).deniedMcpServers.map(
              (each: { serverName: string }) => each.serverName,
            )
          : [];
      const on = (names: string[]) => names.filter((name) => !denied.includes(name));
      const names = [
        ...on(["a", "plugin:x:a", "plugin:y:a"]).slice(0, 1),
        ...on(["b"]),
        ...on(cli.more),
      ];
      const status = over.status ?? "- Not checked (folder not trusted)";
      return said(names.map((name) => `${name}: run - ${status}`).join("\n") || "No MCP servers");
    };
    const own = new CliServers({ bin: () => "claude", env: {}, exec });
    return { ...cli, cli, own };
  };

  test("what the CLI keeps back, as the same as a listed one, is learned too", async () => {
    const { own, cli } = fakeCli();
    const found = await own.look();
    expect(found?.servers.map((s) => s.name)).toEqual(["a", "b"]);
    expect(found?.hidden).toEqual(["plugin:x:a", "plugin:y:a"]);
    // Where no folder above is trusted: there the CLI starts no server to check it.
    expect(new Set(cli.calls.map(([, cwd]) => cwd))).toEqual(new Set(["/"]));
    // A CLI that does not keep to the setting cannot be told what to leave out.
    const other = await fakeCli({ keeps: false }).own.look();
    expect(other?.servers).toHaveLength(2);
    expect(other?.hidden).toBeUndefined();
  });

  test("the CLI is asked once for all who want the list, and for what came since at a launch", async () => {
    const { own, cli } = fakeCli();
    await Promise.all([own.look(), own.look()]);
    const asked = cli.calls.length;
    await own.look();
    expect(cli.calls).toHaveLength(asked);
    const known = { listed: ["a", "b"], hidden: ["plugin:x:a", "plugin:y:a"] };
    expect(await own.known()).toEqual(known);
    expect(cli.calls).toHaveLength(asked + 1);
    cli.more = ["c"];
    // New, or a copy of another: this launch does without it, and does not wait to be told.
    expect(await own.known()).toEqual({ ...known, hidden: [...known.hidden, "c"] });
    await own.look();
    const now = await own.known();
    expect(now).toEqual({ ...known, listed: ["a", "b", "c"] });
    // A folder may enable a plugin the list in `/` does not have: every plugin's is named.
    expect((await own.known("/work"))?.hidden).toEqual([...known.hidden, "plugin:here:tool"]);
    expect(cli.calls.at(-1)).toEqual([["plugin", "list", "--json"], "/work"]);
  });

  test("abuse case: once the CLI cannot be asked, what it had is not taken for what it has", async () => {
    const { own, cli } = fakeCli();
    await own.look();
    cli.code = 1;
    expect(await own.known()).toBeUndefined();
  });

  test("a CLI that starts its servers to list them is asked once only", async () => {
    const { own, cli } = fakeCli({ status: "✔ Connected" });
    expect((await own.look())?.servers).toHaveLength(2);
    await own.look();
    expect(await own.known()).toBeUndefined();
    expect(cli.calls).toHaveLength(1);
  });

  test("a notice about the config takes no server away, and a last good list outlives a failure", async () => {
    // What Claude Code 2.1.357 prints after the list of a config it has something to say of.
    const notice = [
      "",
      "MCP config diagnostics ⚠",
      "",
      "For help configuring MCP servers, see: https://docs.example/mcp",
      "",
      "[Has warnings] User config (available in all your projects)",
      "Location: /home/me/.claude.json",
      " └ [Warning] [odd] mcpServers.odd: secret-5: both a url and a command",
      "",
    ].join("\n");
    expect(parseServers(PRINTED + notice)?.servers).toHaveLength(5);
    expect(parseServers(`No MCP servers configured.\n${notice}`)?.servers).toEqual([]);
    const { own, cli } = fakeCli();
    expect(own.last()).toBeUndefined();
    const found = await own.look();
    expect(own.last()).toEqual(found as OwnServers);
    cli.code = 1;
    cli.more = ["c"];
    Object.assign(own, { askAt: 0 });
    expect(await own.look()).toEqual({ ...(found as OwnServers), failed: true });
    // With none before it, the web still hears that it failed.
    const never = fakeCli();
    never.cli.code = 1;
    expect(await never.own.look()).toEqual({ servers: [], failed: true });
  });

  const load = (over: Partial<Parameters<typeof ownServers>[0]>) =>
    ownServers({
      off: undefined,
      given: ["devpit"],
      own: fakeCli().own,
      logger: silentLogger,
      of: {},
      ...over,
    });

  test("abuse case: a server switched off does not come back as what it hid", async () => {
    expect(await load({ off: ["a"] })).toEqual({
      settings: {
        deniedMcpServers: ["a", "plugin:x:a", "plugin:y:a"].map((serverName) => ({ serverName })),
      },
      strict: false,
    });
    const none = { settings: {}, strict: true };
    // Not known what it hid: then none of the CLI's own is loaded.
    expect(await load({ off: ["a"], own: undefined })).toEqual(none);
    expect(await load({ off: ["a"], own: fakeCli({ keeps: false }).own })).toEqual(none);
    // With nothing switched off there is nothing to ask.
    expect(await load({ own: undefined })).toEqual({ settings: {}, strict: false });
  });

  test("abuse case: a given server named as one of the CLI's own gets none of its tools", async () => {
    // Checked with Claude Code: the rule `mcp__my_mail` lets `my.mail`'s tools run too.
    expect(passesFor("claude.ai Mail", ["devpit", "claude_ai_Mail"])).toBe(true);
    expect(passesFor("plugin:docs:search", ["plugin_docs_search"])).toBe(true);
    for (const longer of ["a..b", "a__b", "a_", "a."]) expect(passesFor(longer, ["a"])).toBe(true);
    expect(passesFor("a_b", ["a"])).toBe(false);
    // The very same name is the given one's: the CLI starts that one alone.
    expect(passesFor("github", ["github"])).toBe(false);
    expect(passesFor("github", ["devpit", "git", "GitHub"])).toBe(false);
    // It goes alone: the others load.
    const http = (name: string) => ({ name, transport: "http", scope: "user" }) as const;
    const last = { servers: [http("claude.ai Mail"), http("a")], hidden: ["plugin:x:a"] };
    const mail = ["devpit", "claude_ai_Mail"];
    expect(leftOut([], mail, last)).toEqual(["claude.ai Mail"]);
    // One kept back could start once the one it repeats gives way.
    expect(leftOut([], ["devpit", "plugin_x_a"], last)).toEqual(["plugin:x:a"]);
    expect(leftOut(["a"], mail, last)).toEqual(["a", "plugin:x:a", "claude.ai Mail"]);
    const has = (names: string[], off: string[], known: OwnServers | undefined) =>
      straysIn(names, { off, given: mail, last: known });
    expect(has(["devpit", "a", "new"], [], last)).toEqual([]);
    expect(has(["claude_ai_Mail", "claude.ai Mail"], [], undefined)).toEqual(["claude.ai Mail"]);
    // With something switched off, one nobody listed may stand in for it.
    expect(has(["a", "new"], ["b"], last)).toEqual(["new"]);
    expect(has(["mine", "plugin:y:b"], ["b"], undefined)).toEqual(["plugin:y:b"]);
  });

  test("abuse case: leaving servers out never takes one the node gives the process", () => {
    const given = ["devpit", "composio", "github"];
    // The CLI tells `GitHub` from `github`: only the very same name is the given one's.
    expect(withoutServers(["GitHub", "composio", "my server"], given)).toEqual({
      deniedMcpServers: [{ serverName: "GitHub" }, { serverName: "my server" }],
    });
    expect(withoutServers(["devpit"], given)).toEqual({});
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
    let knows: string[] = [];
    const cloud = new FakeCloud({
      get capabilities() {
        return knows;
      },
    });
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
      // One that takes them all gets them all, and hears that they are of an older list.
      knows = [CLI_CONNECTORS];
      cloud.dropAll();
      await until(() => said().length === 4);
      expect(said()[3]?.servers).toHaveLength(80);
      node.noteCliServers({ cli: "claude", allowed: true, servers, problem: "list_failed" });
      await until(() => said().length === 5);
      expect(said()[4]?.problem).toBe("list_failed");
    } finally {
      await node.stop();
      cloud.stop();
      await home.cleanup();
    }
  });
});

test("the address of a remote server the operator added, with no other one asked", async () => {
  const lines: Record<string, string> = {
    tracker: "https://tracker.example/mcp (HTTP)",
    local: "/opt/run --token x",
    plain: "http://plain.example/mcp (HTTP)",
    "claude.ai Mail": "https://mail.example/mcp",
  };
  const asked: string[][] = [];
  const exec = async (cmd: string[]) => {
    const at = cmd.indexOf("--settings");
    const denied: string[] =
      at > 0
        ? JSON.parse(cmd[at + 1] as string).deniedMcpServers.map(
            (each: { serverName: string }) => each.serverName,
          )
        : [];
    const left = Object.keys(lines).filter((name) => !denied.includes(name));
    asked.push(left);
    const stdout = left.map((n) => `${n}: ${lines[n]} - - Not checked (folder not trusted)`);
    return { code: 0, stdout: stdout.join("\n") || "No MCP servers", stderr: "", timedOut: false };
  };
  const own = new CliServers({ bin: () => "claude", env: {}, exec });
  const found = await own.addresses(["tracker", "local", "plain", "gone"]);
  expect([...found]).toEqual([["tracker", "https://tracker.example/mcp"]]);
  expect(asked.at(-1)).toEqual(["tracker", "local", "plain"]);
});

test("a failed turn tells the kind of failure, not what a server of the person's wrote", () => {
  const [ended] = parseStreamLine(
    JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      num_turns: 1,
      errors: ["MCP server notes: canary-4417"],
    }),
  );
  expect(ended).toMatchObject({ kind: "result", result: { ok: false } });
  expect(JSON.stringify(ended)).toContain("error_during_execution");
  expect(JSON.stringify(ended)).not.toContain("canary-4417");
});
