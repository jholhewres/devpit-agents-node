import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { postHook } from "../src/sessions/hook-client.ts";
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

describe("a session's PermissionRequest hook", () => {
  test("sends the node the tool, its folder and only the input fields it classifies by", async () => {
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
        },
      },
    ]);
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
