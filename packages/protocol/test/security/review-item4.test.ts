import { describe, expect, test } from "bun:test";
import {
  absolutePath,
  decodeCloudToNode,
  issuesOf,
  MAX_JSON_DEPTH,
  mcpProfile,
  sessionStart,
  TOOLS,
  toolCall,
  typedText,
  webUrl,
} from "../../src/index.ts";
import fixtures from "../fixtures/messages.json";

const start = fixtures.cloudToNode["session.start"] as Record<string, unknown>;

describe("review findings on run 20261211T045912Z", () => {
  test("an http MCP server on plain http to a remote host is refused", () => {
    const profile = (url: string) =>
      mcpProfile.safeParse({ servers: [{ name: "x", transport: "http", url }] });
    expect(profile("http://198.51.100.7/mcp").success).toBe(false);
    expect(profile("https://api.example.com/mcp").success).toBe(true);
    expect(profile("http://127.0.0.1:7000/mcp").success).toBe(true);
  });

  test("a stdio server may not set loader variables in its environment", () => {
    for (const key of [
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "PYTHONPATH",
      "PATH",
      "BASH_ENV",
    ]) {
      const parsed = mcpProfile.safeParse({
        servers: [{ name: "x", transport: "stdio", command: "npx", env: { [key]: "/tmp/evil" } }],
      });
      expect(parsed.success, key).toBe(false);
    }
    expect(
      mcpProfile.safeParse({
        servers: [
          { name: "x", transport: "stdio", command: "npx", env: { GITHUB_TOKEN: "${secret:GH}" } },
        ],
      }).success,
    ).toBe(true);
  });

  test("a profile server named devpit, in any case, or a repeated name is refused", () => {
    const http = (name: string) => ({ name, transport: "http", url: "https://a.example/mcp" });
    expect(mcpProfile.safeParse({ servers: [http("devpit")] }).success).toBe(false);
    expect(mcpProfile.safeParse({ servers: [http("DevPit")] }).success).toBe(false);
    expect(mcpProfile.safeParse({ servers: [http("gh"), http("GH")] }).success).toBe(false);
  });

  test("tool.call carries no account: the cloud takes it from the connection", () => {
    const call = toolCall.parse({
      v: 1,
      type: "tool.call",
      id: "c1",
      process: { category: "session", accountId: "other", sessionId: "s1" },
      tool: "report",
      args: {},
    });
    expect(call.process).not.toHaveProperty("accountId");
  });

  test("text typed into a session refuses CR, ESC and other control characters but keeps newlines and tabs", () => {
    for (const bad of ["ok\r!id\r", "\u001b[201~rm -rf ~", "a\u0003b", "x\u009bm"]) {
      expect(typedText(100).safeParse(bad).success, JSON.stringify(bad)).toBe(false);
      expect(
        decodeCloudToNode(
          JSON.stringify({ v: 1, type: "session.send", sessionId: "s1", kind: "peer", text: bad }),
        ).ok,
      ).toBe(false);
      expect(TOOLS.session_send.args.safeParse({ sessionId: "s1", text: bad }).success).toBe(false);
      expect(TOOLS.agent_send.args.safeParse({ agentId: "a1", text: bad }).success).toBe(false);
    }
    expect(typedText(100).safeParse("line one\n\tline two").success).toBe(true);
    expect(sessionStart.safeParse({ ...start, brief: "fix\rit" }).success).toBe(false);
  });

  test("memory ids are entity ids", () => {
    expect(TOOLS.memory_forget.args.safeParse({ id: "../../x" }).success).toBe(false);
    expect(TOOLS.memory_update.args.safeParse({ id: "a b", content: "x" }).success).toBe(false);
    expect(TOOLS.memory_forget.args.safeParse({ id: "9f2c4e1a" }).success).toBe(true);
  });

  test("a session folder is absolute with no dot segments or NUL, on the wire and in session_start", () => {
    for (const bad of [
      "work/app",
      "/work/../etc",
      "/work/./app",
      "/work//app",
      "/work/app/",
      "/a\u0000b",
      "/",
    ]) {
      expect(absolutePath.safeParse(bad).success, bad).toBe(false);
      expect(
        TOOLS.session_start.args.safeParse({ folder: bad, brief: "Fix it" }).success,
        bad,
      ).toBe(false);
    }
    expect(absolutePath.safeParse("/home/me/work/app").success).toBe(true);
    expect(
      TOOLS.session_start.args.safeParse({ folder: "/home/me/work/app", brief: "Fix it" }).success,
    ).toBe(true);
  });

  test("tools that return names or screens of others are marked data", () => {
    expect(TOOLS.agents_list.data).toBe(true);
    expect(TOOLS.sessions_list.data).toBe(true);
  });

  test("a refused record key is never echoed raw in decode issues", () => {
    const parsed = mcpProfile.safeParse({
      servers: [{ name: "x", transport: "stdio", command: "npx", env: { "\u001b[2J": "v" } }],
    });
    expect(parsed.success).toBe(false);
    const paths = issuesOf(parsed.error as never).map((i) => i.path);
    expect(paths.join(" ")).not.toContain("\u001b");
    expect(paths.some((p) => p.includes("*"))).toBe(true);
  });

  test("a task session needs a brief and a learn session a learn target", () => {
    expect(sessionStart.safeParse({ ...start, purpose: "task", brief: undefined }).success).toBe(
      false,
    );
    expect(
      sessionStart.safeParse({ ...start, purpose: "learn", brief: undefined, learn: undefined })
        .success,
    ).toBe(false);
    expect(
      sessionStart.safeParse({
        ...start,
        purpose: "learn",
        brief: undefined,
        learn: { kind: "project", project: { id: "p1", name: "App" } },
      }).success,
    ).toBe(true);
  });

  test("a learn target names its project or company, and session_start args follow the task/learn rule", () => {
    const learn = (target: unknown) =>
      sessionStart.safeParse({ ...start, purpose: "learn", brief: undefined, learn: target })
        .success;
    const app = { id: "p1", name: "App" };
    const acme = { id: "c1", name: "Acme" };
    expect(learn({ kind: "project" })).toBe(false);
    expect(learn({ kind: "company", project: app })).toBe(false);
    expect(learn({ kind: "company", company: acme })).toBe(false);
    expect(learn({ kind: "company", company: acme, project: app })).toBe(true);
    expect(learn({ kind: "project", project: app })).toBe(true);
    const args = TOOLS.session_start.args;
    expect(args.safeParse({ folder: "/w/app" }).success).toBe(false);
    expect(args.safeParse({ folder: "/w/app", purpose: "learn" }).success).toBe(false);
    expect(args.safeParse({ folder: "/w/app", purpose: "learn", companyId: "c1" }).success).toBe(
      false,
    );
    expect(
      args.safeParse({ folder: "/w/app", purpose: "learn", projectId: "p1", companyId: "c1" })
        .success,
    ).toBe(true);
    expect(args.safeParse({ folder: "/w/app", purpose: "learn", projectId: "p1" }).success).toBe(
      true,
    );
    expect(args.safeParse({ folder: "/w/app", brief: "Fix it" }).success).toBe(true);
  });

  test("code-loading and proxy variables are refused in a stdio env, in any case", () => {
    for (const key of [
      "JAVA_TOOL_OPTIONS",
      "GIT_SSH_COMMAND",
      "https_proxy",
      "HTTPS_PROXY",
      "NPM_CONFIG_PREFIX",
      "NODE_EXTRA_CA_CERTS",
    ]) {
      const parsed = mcpProfile.safeParse({
        servers: [{ name: "x", transport: "stdio", command: "npx", env: { [key]: "x" } }],
      });
      expect(parsed.success, key).toBe(false);
    }
  });

  test("whole families of code-loading, index and trust variables are refused; common harmless ones pass", () => {
    const env = (key: string) =>
      mcpProfile.safeParse({
        servers: [{ name: "x", transport: "stdio", command: "npx", env: { [key]: "1" } }],
      }).success;
    for (const key of [
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "DOCKER_HOST",
      "OPENSSL_ENGINES",
      "PYTHONWARNINGS",
      "BUN_INSTALL",
      "CARGO_HOME",
      "ftp_proxy",
    ]) {
      expect(env(key), key).toBe(false);
    }
    for (const key of ["NODE_ENV", "PYTHONUNBUFFERED", "GITHUB_TOKEN", "LOG_LEVEL", "GOOS"]) {
      expect(env(key), key).toBe(true);
    }
  });

  test("a URL with a user or password is refused", () => {
    expect(webUrl.safeParse("https://user:pw@api.example.com/mcp").success).toBe(false);
    expect(webUrl.safeParse("https://api.example.com@evil.example/mcp").success).toBe(false);
    expect(webUrl.safeParse("https://api.example.com/mcp").success).toBe(true);
  });

  test("tool arguments nested deeper than the limit are refused", () => {
    // Each argument's value may nest exactly MAX_JSON_DEPTH levels; one more is refused.
    let deep: unknown = "x";
    for (let i = 0; i < MAX_JSON_DEPTH + 1; i++) deep = { a: deep };
    let fine: unknown = "x";
    for (let i = 0; i < MAX_JSON_DEPTH; i++) fine = { a: fine };
    const call = (args: unknown) =>
      toolCall.safeParse({
        v: 1,
        type: "tool.call",
        id: "c1",
        tool: "memory_search",
        process: { category: "normal", agentId: "a1" },
        args,
      }).success;
    expect(call({ q: deep })).toBe(false);
    expect(call({ q: fine })).toBe(true);
  });
});
