import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { postBarred, postHook } from "../src/sessions/hook-client.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let server: ReturnType<typeof Bun.serve> | undefined;
let received: { path: string; body: Record<string, unknown> }[] = [];
let env: Record<string, string>;

beforeAll(async () => {
  home = await tempHome("dpn-hookclient-");
  const socket = join(home.home, "node.sock");
  server = Bun.serve({
    unix: socket,
    async fetch(req) {
      const body = (await req.json()) as Record<string, unknown>;
      received.push({ path: new URL(req.url).pathname, body });
      return new Response(null, { status: 204 });
    },
  });
  env = {
    DEVPIT_NODE_SOCKET: socket,
    DEVPIT_SESSION_ID: "s1",
    DEVPIT_SESSION_TOKEN: "t",
    DEVPIT_SESSION_DIR: home.home,
  };
});
afterAll(async () => {
  server?.stop(true);
  await home.cleanup();
});

const request = (input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: input,
    cwd: "/w",
    ...extra,
  });

test("what the guard held back goes to the node as a tool, a rule and a decision", async () => {
  received = [];
  const barred = { tool: "Bash", rule: "command", decision: "ask" } as const;
  await postBarred(env, barred);
  expect(received).toEqual([{ path: "/hooks/s1/PreToolUse", body: barred }]);
  // Started by hand, with no node to tell.
  await postBarred({}, barred);
  expect(received).toHaveLength(1);
});

describe("a session's PermissionRequest hook", () => {
  test("sends the node the tool, its folder, the fields it classifies by, and all of it to be read", async () => {
    received = [];
    await postHook(
      env,
      "PermissionRequest",
      request({ command: "ls", description: "list", content: "secret" }),
    );
    expect(received).toEqual([
      {
        path: "/hooks/s1/PermissionRequest",
        body: {
          hook_event_name: "PermissionRequest",
          tool_name: "Bash",
          cwd: "/w",
          tool_input: { command: "ls" },
          shown: { command: "ls", description: "list", content: "secret" },
        },
      },
    ]);
  });

  test("says the mode the session is in, and nothing of a subagent's own", async () => {
    received = [];
    const auto = { permission_mode: "auto" };
    await postHook(env, "PermissionRequest", request({ command: "ls" }, auto));
    await postHook(env, "Stop", JSON.stringify(auto));
    await postHook(
      env,
      "PermissionRequest",
      request({ command: "ls" }, { ...auto, agent_id: "a" }),
    );
    await postHook(env, "Stop", JSON.stringify({ permission_mode: ["auto"] }));
    expect(received.map((r) => r.body.permission_mode)).toEqual([
      "auto",
      "auto",
      undefined,
      undefined,
    ]);
  });

  test("a long text is sent in part, up to a whole word, and said to be; too many are not sent", async () => {
    received = [];
    const input = { file_path: "/w/a", content: `${"x ".repeat(31_990)}${"y".repeat(60)}` };
    await postHook(env, "PermissionRequest", request(input, { tool_name: "Write" }));
    await postHook(
      env,
      "PermissionRequest",
      request({ file_path: "/w/a", edits: Array(9).fill({ new_string: "z ".repeat(30_000) }) }),
    );
    const [cut, none] = received.map((r) => r.body);
    expect(cut?.shown_cut).toBe(true);
    expect(cut?.shown).toEqual({ ...input, content: "x ".repeat(31_990) });
    expect(none).toMatchObject({ tool_input: { file_path: "/w/a" }, shown_cut: true });
    expect(none).not.toHaveProperty("shown");
  });

  test("abuse case: a field too long or not text sends no request at all, never a cut one", async () => {
    received = [];
    await postHook(
      env,
      "PermissionRequest",
      request({ command: `ls ${"x".repeat(32_001)}; git push` }),
    );
    await postHook(env, "PermissionRequest", request({ command: ["git", "push"] }));
    await postHook(env, "PermissionRequest", request({ command: "ls" }, { cwd: 7 }));
    for (const r of received) expect(r.body).toEqual({ hook_event_name: "PermissionRequest" });
    expect(received).toHaveLength(3);
  });

  test("a request no node took is not kept for a later node: its dialog would be gone", async () => {
    server?.stop(true);
    await postHook(env, "PermissionRequest", request({ command: "ls" }));
    expect(await Bun.file(join(home.home, "hook-missed.json")).exists()).toBe(false);
    await postHook(env, "Notification", JSON.stringify({ message: "Allow Bash?" }));
    expect(await Bun.file(join(home.home, "hook-missed.json")).json()).toEqual({
      event: "Notification",
      message: "Allow Bash?",
    });
  });
});
