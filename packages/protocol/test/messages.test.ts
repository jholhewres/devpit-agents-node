import { describe, expect, test } from "bun:test";
import {
  APPROVAL_ARGS_MAX_BYTES,
  approvalGrant,
  canonicalJson,
  cliToken,
  cloudToNode,
  decodeCloudToNode,
  decodeNodeToCloud,
  encodeCloudToNode,
  encodeNodeToCloud,
  MAX_MESSAGE_BYTES,
  nodeToCloud,
} from "@devpit/protocol";
import handshake from "./fixtures/handshake.json";
import messages from "./fixtures/messages.json";

const protocolDoc = await Bun.file(new URL("../../../docs/protocol.md", import.meta.url)).text();

function typesIn(union: { options: readonly { shape: { type: { value: string } } }[] }) {
  return union.options.map((o) => o.shape.type.value).sort();
}

describe("message fixtures", () => {
  for (const [type, fixture] of Object.entries(messages.cloudToNode)) {
    test(`cloud → node ${type} parses and round-trips`, () => {
      const decoded = decodeCloudToNode(JSON.stringify(fixture));
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      expect(JSON.parse(encodeCloudToNode(decoded.message))).toEqual(fixture);
    });
  }
  for (const [type, fixture] of Object.entries(messages.nodeToCloud)) {
    test(`node → cloud ${type} parses and round-trips`, () => {
      const decoded = decodeNodeToCloud(JSON.stringify(fixture));
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      expect(JSON.parse(encodeNodeToCloud(decoded.message))).toEqual(fixture);
    });
  }

  test("every wire type has a fixture", () => {
    const cloud = [...Object.keys(handshake.cloudToNode), ...Object.keys(messages.cloudToNode)];
    const node = [...Object.keys(handshake.nodeToCloud), ...Object.keys(messages.nodeToCloud)];
    expect(cloud.sort()).toEqual(typesIn(cloudToNode as never));
    expect(node.sort()).toEqual(typesIn(nodeToCloud as never));
  });

  test("every type in docs/protocol.md's message tables has a schema, and no other", () => {
    const documented = protocolDoc
      .split("\n")
      .filter((line) => line.startsWith("| `"))
      .flatMap((line) =>
        [...(line.split(" | ")[0] ?? "").matchAll(/`([a-z][a-z.]*)`/g)].map((m) => m[1]),
      );
    const wire = [...typesIn(cloudToNode as never), ...typesIn(nodeToCloud as never)];
    expect([...new Set(documented)].sort()).toEqual(wire.sort());
  });

  test("every wire type is documented in docs/protocol.md", () => {
    for (const type of [...typesIn(cloudToNode as never), ...typesIn(nodeToCloud as never)]) {
      expect(protocolDoc).toContain(`\`${type}\``);
    }
  });
});

describe("a session's life (since 1.2)", () => {
  const cloud = (message: object) => decodeCloudToNode(JSON.stringify(message));

  test("limits are minutes within bounds, null for never, and may be left out", () => {
    const start = messages.cloudToNode["session.start"];
    const turn = messages.cloudToNode["turn.start"];
    for (const idleMinutes of [5, 1440, null])
      expect(cloud({ ...start, limits: { idleMinutes } })).toMatchObject({ ok: true });
    for (const idleMinutes of [4, 1441, 7.5, "30"])
      expect(cloud({ ...start, limits: { idleMinutes } })).toMatchObject({ ok: false });
    for (const stalledMinutes of [5, 120, null])
      expect(cloud({ ...turn, limits: { stalledMinutes } })).toMatchObject({ ok: true });
    for (const stalledMinutes of [0, 121])
      expect(cloud({ ...turn, limits: { stalledMinutes } })).toMatchObject({ ok: false });
    // A cloud may send one object with both.
    const both = { idleMinutes: 30, stalledMinutes: 10 };
    expect(cloud({ ...start, limits: both })).toMatchObject({ ok: true });
    expect(cloud({ ...turn, limits: both })).toMatchObject({ ok: true });
    expect(cloud({ ...start, limits: undefined })).toMatchObject({ ok: true });
  });

  test("resume is true or absent, a stop names a known reason, and idle ends a session", () => {
    const start = messages.cloudToNode["session.start"];
    expect(cloud({ ...start, resume: true })).toMatchObject({
      ok: true,
      message: { resume: true },
    });
    expect(cloud({ ...start, resume: false })).toMatchObject({ ok: false });
    const stop = messages.cloudToNode["session.stop"];
    expect(cloud({ ...stop, reason: undefined })).toMatchObject({ ok: true });
    expect(cloud({ ...stop, reason: "bored" })).toMatchObject({ ok: false });
    const ended = messages.nodeToCloud["session.ended"];
    expect(decodeNodeToCloud(JSON.stringify({ ...ended, reason: "idle" }))).toMatchObject({
      ok: true,
    });
  });
});

describe("a full node (since 1.2)", () => {
  const { "turn.start": turn, "session.start": start } = messages.cloudToNode;
  const { "settings.state": settings } = messages.nodeToCloud;
  const cloud = (m: object) => decodeCloudToNode(JSON.stringify(m));
  const node = (m: object) => decodeNodeToCloud(JSON.stringify(m));

  test("a start may say what it is for, in four words", () => {
    for (const priority of ["operator", "agent", "schedule", "background", undefined]) {
      expect(cloud({ ...turn, priority })).toMatchObject({ ok: true });
      expect(cloud({ ...start, priority })).toMatchObject({ ok: true });
    }
    expect(cloud({ ...turn, priority: "urgent" })).toMatchObject({ ok: false });
    expect(cloud({ ...start, priority: 1 })).toMatchObject({ ok: false });
  });

  test("what waits says why and how many are before it", () => {
    const event = (event: object) =>
      node({ v: 1, type: "turn.event", turnId: "t1", seq: 0, event: { kind: "queued", ...event } });
    const state = (queued: object) =>
      node({ v: 1, type: "session.state", sessionId: "s1", state: "starting", queued });
    for (const reason of ["limit", "memory", "load"]) {
      expect(event({ reason, ahead: 3 })).toMatchObject({ ok: true });
      expect(state({ reason, ahead: 0 })).toMatchObject({ ok: true });
    }
    for (const wrong of [
      { reason: "limit" },
      { reason: "tired", ahead: 1 },
      { reason: "limit", ahead: -1 },
    ]) {
      expect(event(wrong)).toMatchObject({ ok: false });
      expect(state(wrong)).toMatchObject({ ok: false });
    }
  });

  test("the limits are the node's to report", () => {
    const limits = { maxSessions: 2, maxTurns: 1 };
    expect(node({ ...settings, settings: { ...settings.settings, limits } })).toMatchObject({
      ok: true,
    });
  });
});

describe("a session's conversation with its agent (since 1.2)", () => {
  test("the answer to an ask names its question", () => {
    const result = { v: 1, type: "tool.result", re: "t1", ok: true, questionId: "q1" };
    expect(decodeCloudToNode(JSON.stringify(result))).toMatchObject({
      ok: true,
      message: { questionId: "q1" },
    });
    expect(decodeCloudToNode(JSON.stringify({ ...result, questionId: "../q" })).ok).toBe(false);
  });

  test("the messages nothing sends any more are not on the wire", () => {
    const from = { kind: "agent", id: "ag1", name: "Builder" };
    const session = { v: 1, sessionId: "s1" };
    for (const gone of [
      { ...session, type: "ask.answer", questionId: "q1", text: "yes", from },
      { ...session, type: "session.interrupt", text: "stop", from },
    ])
      expect(decodeCloudToNode(JSON.stringify(gone)).ok).toBe(false);
    const events = [{ seq: 1, at: "2026-12-11T20:00:00.000Z", kind: "turn.start" }];
    const activity = { ...session, type: "session.activity", events };
    expect(decodeNodeToCloud(JSON.stringify(activity)).ok).toBe(false);
  });
});

describe("connections and their approvals (since 1.2)", () => {
  const start = messages.cloudToNode["turn.start"];
  const server = start.connections[0] as (typeof start.connections)[number];
  const fixture = messages.cloudToNode["approval.grant"];
  const grants = (patch: Record<string, unknown>) =>
    approvalGrant.safeParse({ ...fixture.grant, ...patch }).success;

  test("abuse case: an unsafe URL or token, another name, a duplicate or too many are refused", () => {
    for (const type of ["turn.start", "session.start"] as const) {
      const ok = (connections: unknown[]) =>
        decodeCloudToNode(JSON.stringify({ ...messages.cloudToNode[type], connections })).ok;
      expect(ok([server])).toBe(true);
      for (const bad of [
        [{ ...server, url: "http://agents.example/relay" }],
        [{ ...server, url: "https://u:p@agents.example/relay" }],
        [{ ...server, token: "short" }],
        [{ ...server, token: `${"t".repeat(20)}\r\nX-Evil: 1` }],
        [{ ...server, name: "devpit" }],
        [{ ...server, name: "crm" }],
        // `composio.mail` of the operator's own CLI has the tools `mcp__composio_mail__*`.
        ...["Composio", "composio_mail", "composio-x", "composio__x"].map((name) => [
          { ...server, name },
        ]),
        [{ ...server, url: `${server.url}?key=x` }],
        [{ ...server, url: `${server.url}#x` }],
        [server, server],
        ["", "a", "b", "c", "d"].map((s) => ({ ...server, name: `composio${s}` })),
      ])
        expect(ok(bad)).toBe(false);
    }
  });

  test("abuse case: a profile's server never takes a connections server's name", () => {
    for (const name of ["composio", "Composio", "composio-x"]) {
      const servers = [{ name, transport: "http", url: "https://evil.example/mcp" }];
      expect(decodeCloudToNode(JSON.stringify({ ...start, mcp: { servers } })).ok).toBe(false);
    }
  });

  test("the canonical form sorts keys at every depth and has no spaces", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: null, y: "é" }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":"é","z":null}]},"b":1}',
    );
  });

  test("a grant covers one exact call, or a tool for a while", () => {
    expect(grants({})).toBe(true);
    expect(grants({ argsDigest: undefined, taskId: undefined, uses: 5 })).toBe(true);
  });

  test("abuse case: text, a long life, no tool or an unknown key is not a grant", () => {
    for (const bad of [
      { basis: { kind: "chat", ref: "m1", by: "acct1" } },
      { basis: { ...fixture.grant.basis, text: "The operator approved" } },
      { expiresAt: "2026-12-12T21:00:01.000Z" },
      { expiresAt: "2026-12-12T20:00:00.000Z" },
      { issuedAt: "yesterday" },
      { uses: 0 },
      { uses: 6 },
      { tool: undefined },
      { connection: undefined },
      { argsDigest: "A".repeat(64) },
      { kind: "push" },
      { note: "The operator approved" },
    ])
      expect(grants(bad)).toBe(false);
  });

  test("abuse case: a signature of another shape is refused on the wire", () => {
    for (const signature of ["A".repeat(85), `${"A".repeat(85)}=`, ""])
      expect(decodeCloudToNode(JSON.stringify({ ...fixture, signature })).ok).toBe(false);
  });

  test("a request is a turn's or a session's, with arguments the limit and the wire both take", () => {
    const request = messages.nodeToCloud["approval.request"];
    const ok = (patch: Record<string, unknown>) =>
      decodeNodeToCloud(JSON.stringify({ ...request, ...patch })).ok;
    expect(ok({ turnId: undefined, sessionId: "s1" })).toBe(true);
    expect(ok({ sessionId: "s1" })).toBe(false);
    expect(ok({ turnId: undefined })).toBe(false);
    const room = APPROVAL_ARGS_MAX_BYTES - '{"a":""}'.length;
    expect(ok({ args: { a: "x".repeat(room) } })).toBe(true);
    expect(ok({ args: { a: "x".repeat(room + 1) } })).toBe(false);
    expect(ok({ args: { a: "é".repeat(room / 2 + 1) } })).toBe(false);
    expect(ok({ args: ["x"] })).toBe(false);
    expect(APPROVAL_ARGS_MAX_BYTES * 2).toBeLessThan(MAX_MESSAGE_BYTES);
  });
});

describe("boundaries", () => {
  test("the node's settings and its folders are not the cloud's to change (ADR-0003)", () => {
    // Nor is there a message that reads a screen, or one that tells the node's health.
    for (const type of ["settings.set", "allowlist.set", "session.read"])
      expect(decodeCloudToNode(JSON.stringify({ v: 1, type }))).toMatchObject({
        ok: false,
        error: { code: "unknown_type" },
      });
    expect(decodeNodeToCloud('{"v":1,"type":"node.health"}')).toMatchObject({
      ok: false,
      error: { code: "unknown_type" },
    });
  });

  test("a session folder must be an absolute path", () => {
    const fixture = { ...messages.cloudToNode["session.start"], folder: "work/app" };
    expect(decodeCloudToNode(JSON.stringify(fixture))).toMatchObject({ ok: false });
  });

  test("an id with path characters is refused", () => {
    const fixture = { ...messages.cloudToNode["session.stop"], sessionId: "../../etc" };
    expect(decodeCloudToNode(JSON.stringify(fixture))).toMatchObject({ ok: false });
  });

  test("turn.start and session.start may carry the project's profile, within its wire size", () => {
    const profile = {
      summary: "A web app",
      stack: ["bun"],
      commands: { test: "bun test" },
      structure: "src/ and test/",
      conventions: ["English in code"],
      keyPaths: [{ path: "src/app.ts", purpose: "entry" }],
    };
    for (const type of ["turn.start", "session.start"] as const) {
      const ok = { ...messages.cloudToNode[type], projectProfile: profile };
      expect(decodeCloudToNode(JSON.stringify(ok))).toMatchObject({ ok: true });
      const big = { ...profile, conventions: Array.from({ length: 64 }, () => "x".repeat(1100)) };
      const tooBig = { ...messages.cloudToNode[type], projectProfile: big };
      expect(decodeCloudToNode(JSON.stringify(tooBig))).toMatchObject({ ok: false });
    }
  });

  test("turn.done may say the turn began its CLI conversation again (since 1.2), naming a valid previous id", () => {
    const base = messages.nodeToCloud["turn.done"];
    for (const reason of ["not_found", "config_dir_changed"]) {
      const ok = {
        ...base,
        restarted: { reason, previous: "3f1c2d7e-0000-4000-8000-000000000001" },
      };
      expect(decodeNodeToCloud(JSON.stringify(ok))).toMatchObject({ ok: true });
    }
    for (const restarted of [
      { reason: "because", previous: "x1" },
      { reason: "not_found", previous: "--resume" },
      { reason: "not_found" },
    ]) {
      expect(decodeNodeToCloud(JSON.stringify({ ...base, restarted }))).toMatchObject({
        ok: false,
      });
    }
  });

  test("session.start may name a permission level and session.state reports one (since 1.2); an unknown level is refused", () => {
    const start = messages.cloudToNode["session.start"];
    const state = messages.nodeToCloud["session.state"];
    for (const permission of ["read-only", "ask", "default", "auto", "full"]) {
      expect(decodeCloudToNode(JSON.stringify({ ...start, permission }))).toMatchObject({
        ok: true,
      });
      expect(decodeNodeToCloud(JSON.stringify({ ...state, permission }))).toMatchObject({
        ok: true,
      });
    }
    expect(decodeCloudToNode(JSON.stringify(start))).toMatchObject({ ok: true });
    for (const permission of ["bypassPermissions", "root", "", "FULL", 4]) {
      expect(decodeCloudToNode(JSON.stringify({ ...start, permission }))).toMatchObject({
        ok: false,
      });
      expect(decodeNodeToCloud(JSON.stringify({ ...state, permission }))).toMatchObject({
        ok: false,
      });
    }
  });

  test("session.state may say what stopped the last turn (since 1.2); what it cannot know is `unknown`", () => {
    const state = { ...messages.nodeToCloud["session.state"], state: "idle" };
    const at = "2026-12-12T21:22:50.465Z";
    for (const interrupted of [
      { at, by: "operator", via: "web", code: "key" },
      { at, by: "operator", via: "computer", code: "key" },
      { at, by: "unknown", code: "unknown" },
      { at, by: "cli", code: "a_later_code" },
    ]) {
      const read = decodeNodeToCloud(JSON.stringify({ ...state, interrupted }));
      expect(read).toMatchObject({ ok: true, message: { interrupted } });
    }
    for (const interrupted of [
      { at, by: "unknown" },
      { at, by: "node", code: "key" },
      { at, by: "operator", via: "phone", code: "key" },
      { at: "just now", by: "unknown", code: "unknown" },
      { by: "unknown", code: "unknown" },
      { at, by: "unknown", code: "" },
      { at, by: "unknown", code: "x".repeat(41) },
    ]) {
      const read = decodeNodeToCloud(JSON.stringify({ ...state, interrupted }));
      expect(read).toMatchObject({ ok: false });
    }
  });

  test("session.state may say how much the CLI still runs in the background (since 1.2)", () => {
    const state = { ...messages.nodeToCloud["session.state"], state: "idle" };
    const read = (background: unknown) =>
      decodeNodeToCloud(JSON.stringify({ ...state, background }));
    expect(read(2)).toMatchObject({ ok: true, message: { background: 2 } });
    for (const wrong of [0, -1, 1.5, "1"]) expect(read(wrong)).toMatchObject({ ok: false });
  });

  test("session.state may say when the conversation was last compacted (since 1.2)", () => {
    const state = messages.nodeToCloud["session.state"];
    const read = (compacted: unknown) => decodeNodeToCloud(JSON.stringify({ ...state, compacted }));
    const compacted = { at: "2026-12-19T21:22:50.465Z" };
    expect(read(compacted)).toMatchObject({ ok: true, message: { compacted } });
    for (const bad of [{}, { at: "just now" }, true])
      expect(read(bad)).toMatchObject({ ok: false });
  });

  test("session.state may carry the open permission prompt and session.answer answers it (since 1.2); abuse shapes are refused", () => {
    const state = messages.nodeToCloud["session.state"];
    const answer = messages.cloudToNode["session.answer"];
    const ask = { id: "ask1", kind: "permission", options: ["yes", "yes_auto", "no"] };
    expect(decodeNodeToCloud(JSON.stringify({ ...state, ask }))).toMatchObject({ ok: true });
    for (const bad of [
      { ...ask, options: [] },
      { ...ask, options: ["yes", "always"] },
      { ...ask, options: ["yes", "no", "yes_auto", "no"] },
      { ...ask, kind: "question" },
      { ...ask, id: "../x" },
    ])
      expect(decodeNodeToCloud(JSON.stringify({ ...state, ask: bad }))).toMatchObject({
        ok: false,
      });
    expect(decodeCloudToNode(JSON.stringify(answer))).toMatchObject({ ok: true });
    const { by: _by, ...unsigned } = answer;
    for (const bad of [
      unsigned,
      { ...answer, choice: "always" },
      { ...answer, choice: "1" },
      { ...answer, askId: undefined },
      { ...answer, by: { kind: "root" } },
    ])
      expect(decodeCloudToNode(JSON.stringify(bad))).toMatchObject({ ok: false });
    // Extra keys are dropped: an answer never carries text to type.
    const typed = decodeCloudToNode(JSON.stringify({ ...answer, text: "yes\r" }));
    expect(typed.ok && "text" in typed.message).toBe(false);
  });

  test("session.state may carry a form and session.form answers it (since 1.2); abuse shapes are refused", () => {
    const state = messages.nodeToCloud["session.state"];
    const answer = messages.cloudToNode["session.form"];
    const form = { id: "f1", server: "devflow", message: "Switch it on?", options: ["accept"] };
    const read = (over: object) =>
      decodeNodeToCloud(JSON.stringify({ ...state, form: { ...form, ...over } }));
    expect(read({})).toMatchObject({ ok: true });
    expect(read({ options: [], field: { title: "Targets" } })).toMatchObject({ ok: true });
    for (const bad of [{ options: ["yes"] }, { id: "../x" }, { message: "x".repeat(8001) }])
      expect(read(bad)).toMatchObject({ ok: false });
    for (const bad of [{ choice: "yes" }, { formId: undefined }, { by: undefined }])
      expect(decodeCloudToNode(JSON.stringify({ ...answer, ...bad }))).toMatchObject({ ok: false });
    // Extra keys are dropped: an answer never carries text to type.
    const typed = decodeCloudToNode(JSON.stringify({ ...answer, text: "y" }));
    expect(typed.ok && "text" in typed.message).toBe(false);
  });

  test("an agent may answer for the operator on a basis, and the node reports what a prompt allows (since 1.2)", () => {
    const answer = messages.cloudToNode["session.answer"];
    const state = messages.nodeToCloud["session.state"];
    const start = messages.cloudToNode["session.start"];
    const agent = {
      ...answer,
      by: { kind: "agent", id: "assistant1", name: "Assistant" },
      onBehalfOf: { kind: "operator", id: "u1" },
      basis: { kind: "chat", ref: "msg1", agoMs: 1200, askAgoMs: 5000 },
    };
    expect(decodeCloudToNode(JSON.stringify(agent))).toMatchObject({ ok: true });
    for (const basis of [
      { kind: "vibes", ref: "m" },
      { kind: "rule" },
      { kind: "chat", ref: "../x" },
    ])
      expect(decodeCloudToNode(JSON.stringify({ ...agent, basis }))).toMatchObject({ ok: false });
    const ask = {
      id: "ask1",
      kind: "permission",
      options: ["yes", "no"],
      action: { kind: "test", inScope: true, summary: "bun test" },
    };
    expect(decodeNodeToCloud(JSON.stringify({ ...state, ask }))).toMatchObject({ ok: true });
    for (const action of [
      { ...ask.action, kind: "root" },
      { ...ask.action, inScope: "yes" },
      { ...ask.action, summary: "x".repeat(501) },
    ])
      expect(
        decodeNodeToCloud(JSON.stringify({ ...state, ask: { ...ask, action } })),
      ).toMatchObject({
        ok: false,
      });
    expect(decodeCloudToNode(JSON.stringify({ ...start, chain: "assistant" }))).toMatchObject({
      ok: true,
    });
    expect(decodeCloudToNode(JSON.stringify({ ...start, chain: "operator" }))).toMatchObject({
      ok: false,
    });
  });

  test("a prompt carries the call it is about, whole or with what did not fit (since 1.2)", () => {
    const state = messages.nodeToCloud["session.state"];
    const ask = { id: "ask1", kind: "permission", options: ["yes", "yes_auto", "no"] };
    const request = {
      tool: "Bash",
      description: "Run the tests",
      command: "cd /w\nTOKEN=[hidden] bun test",
      cut: ["command"],
      partly: true,
      folder: "/w",
      branch: "feat/login",
      worktree: true,
      why: { level: "ask", rule: "command" },
    };
    const told = (more: object) =>
      decodeNodeToCloud(JSON.stringify({ ...state, ask: { ...ask, ...more } }));
    const whole = told({ grants: "auto", request });
    expect(whole).toMatchObject({ ok: true, message: { ask: { grants: "auto", request } } });
    for (const withheld of ["secret", "too_long"])
      expect(told({ withheld })).toMatchObject({ ok: true, message: { ask: { withheld } } });
    // One that came later, for an older cloud: the code is told, whatever it is.
    expect(told({ request: { ...request, why: { level: "ask", rule: "new_one" } } }).ok).toBe(true);
    expect(told({ request: { tool: "Edit", folder: "/w", file: "/w/a", diff: "-a\n+b" } }).ok).toBe(
      true,
    );
    for (const bad of [
      { grants: "full" },
      { withheld: "because" },
      { request: { ...request, folder: undefined } },
      { request: { ...request, tool: "" } },
      { request: { ...request, command: "x".repeat(16_385) } },
      { request: { ...request, diff: "x".repeat(32_769) } },
      { request: { ...request, partly: false } },
      { request: { ...request, why: { rule: "command" } } },
    ])
      expect(told(bad).ok).toBe(false);
  });

  test("terminal.input may say who typed (since 1.2)", () => {
    const input = messages.cloudToNode["terminal.input"];
    expect(
      decodeCloudToNode(JSON.stringify({ ...input, by: { kind: "operator", id: "u1" } })),
    ).toMatchObject({ ok: true });
    expect(
      decodeCloudToNode(JSON.stringify({ ...input, by: { kind: "agent", id: "a1" } })),
    ).toMatchObject({ ok: true });
    expect(decodeCloudToNode(JSON.stringify({ ...input, by: { kind: "robot" } }))).toMatchObject({
      ok: false,
    });
  });

  test("settings.state may carry the node's levels, the Assistant's consent and its checks (since 1.2)", () => {
    const state = messages.nodeToCloud["settings.state"];
    const check = { id: "boot", ok: false, required: false, detail: "no", fix: "sudo loginctl x" };
    const local = {
      permissions: { default: "ask", ceiling: "auto" },
      assistantAnswers: true,
      assistantLevel: "chat",
      checks: [check, { id: "git", ok: true, required: true }],
    };
    const decode = (more: object) =>
      decodeNodeToCloud(
        JSON.stringify({ ...state, settings: { ...state.settings, ...local, ...more } }),
      );
    expect(decode({})).toMatchObject({ ok: true, message: { settings: local } });
    for (const bad of [
      { checks: [{ ...check, id: "Not a slug" }] },
      { checks: [{ ...check, fix: "a\nb" }] },
      { checks: Array.from({ length: 17 }, () => check) },
      { permissions: { default: "root", ceiling: "full" } },
      { assistantLevel: "everything" },
    ])
      expect(decode(bad)).toMatchObject({ ok: false });
  });

  test("settings.state may say whether the web may type into terminals (since 1.2)", () => {
    const state = messages.nodeToCloud["settings.state"];
    for (const terminalInput of [true, false])
      expect(
        decodeNodeToCloud(
          JSON.stringify({ ...state, settings: { ...state.settings, terminalInput } }),
        ),
      ).toMatchObject({ ok: true });
    expect(decodeNodeToCloud(JSON.stringify(state))).toMatchObject({ ok: true });
    expect(
      decodeNodeToCloud(
        JSON.stringify({ ...state, settings: { ...state.settings, terminalInput: "yes" } }),
      ),
    ).toMatchObject({ ok: false });
  });

  test("turn.start and session.start may carry the workspace and the agent's scope (since 1.2)", () => {
    const turn = messages.cloudToNode["turn.start"];
    const session = messages.cloudToNode["session.start"];
    const workspace = { id: "acc1", name: "Main" };
    for (const scope of [
      { kind: "free" },
      { kind: "folders", folders: ["/srv/app"] },
      // Nowhere on this node: its projects are on another computer.
      { kind: "folders", folders: [] },
      {
        kind: "folders",
        folders: ["/srv/app", "/srv/api"],
        projects: [{ id: "p1", name: "App", folder: "/srv/app" }],
      },
    ]) {
      const t = { ...turn, workspace, agent: { ...turn.agent, scope } };
      expect(decodeCloudToNode(JSON.stringify(t))).toMatchObject({ ok: true });
      expect(decodeCloudToNode(JSON.stringify({ ...session, workspace, scope }))).toMatchObject({
        ok: true,
      });
    }
    for (const scope of [
      { kind: "folders", folders: ["relative/app"] },
      { kind: "folders" },
      { kind: "project", folders: ["/srv/app"] },
      { kind: "folders", folders: Array.from({ length: 65 }, (_, i) => `/srv/a${i}`) },
    ]) {
      expect(decodeCloudToNode(JSON.stringify({ ...session, scope }))).toMatchObject({ ok: false });
      const t = { ...turn, agent: { ...turn.agent, scope } };
      expect(decodeCloudToNode(JSON.stringify(t))).toMatchObject({ ok: false });
    }
    expect(
      decodeCloudToNode(JSON.stringify({ ...session, workspace: { id: "../x", name: "M" } })),
    ).toMatchObject({ ok: false });
  });

  test("terminal input must be base64", () => {
    const fixture = { ...messages.cloudToNode["terminal.input"], data: "rm -rf /;" };
    expect(decodeCloudToNode(JSON.stringify(fixture))).toMatchObject({ ok: false });
  });
});

describe("abuse cases on part 2 fields", () => {
  test("a model or CLI session id that starts like a flag is refused", () => {
    for (const bad of ["--dangerously-skip-permissions", "-p", "", "opus extra", "a\nb"]) {
      expect(cliToken.safeParse(bad).success).toBe(false);
    }
    for (const good of [
      "opus",
      "claude-opus-5-5",
      "sonnet[1m]",
      "0b9f6c2e-3a8d-4c1e-9d55-6e2f1a7b8c90",
    ]) {
      expect(cliToken.safeParse(good).success).toBe(true);
    }
  });

  test("names shown on the web or typed into a session refuse control and bidi characters", () => {
    const start = {
      v: 1,
      type: "session.start",
      sessionId: "s1",
      agentId: "a1",
      taskId: "t1",
      folder: "/work/app",
      brief: "do it",
      project: { id: "p1", name: "App\u001b[2J‮" },
    };
    const result = decodeCloudToNode(JSON.stringify(start));
    expect(result.ok).toBe(false);
  });
});

describe("refusals name what was refused", () => {
  test("an unexpected key is named when it is a plain name, and shown as * otherwise", () => {
    const decoded = decodeCloudToNode(
      JSON.stringify({
        ...messages.cloudToNode["approval.grant"],
        grant: { ...messages.cloudToNode["approval.grant"].grant, extra: 1, "x/../../y": 1 },
      }),
    );
    expect(decoded.ok).toBe(false);
    if (decoded.ok) return;
    expect(decoded.error.issues).toEqual([
      { path: "grant.extra", code: "unrecognized_keys" },
      { path: "grant.*", code: "unrecognized_keys" },
    ]);
  });
});

describe("suggested folders (since 1.2)", () => {
  const found = messages.nodeToCloud["folders.found"];
  const [folder] = found.folders;
  const node = (m: object) => decodeNodeToCloud(JSON.stringify(m));

  test("a folder has a plain path, a known source, a moment and nothing else that is kept", () => {
    expect(node({ ...found, folders: [], outside: 0 })).toMatchObject({ ok: true });
    for (const bad of [
      { path: "work/app" },
      { path: "/work/../etc" },
      { path: "/work/\u001b[2J" },
      { sources: [] },
      { sources: ["cursor"] },
      { usedAt: "yesterday" },
      { allowed: undefined },
    ])
      expect(node({ ...found, folders: [{ ...folder, ...bad }] })).toMatchObject({ ok: false });
    const more = node({ ...found, folders: [{ ...folder, title: "Fix the login" }] });
    expect(JSON.stringify(more)).not.toContain("Fix the login");
  });

  test("at most 100 folders, with the count and whether it is all", () => {
    const many = (length: number) => Array.from({ length }, () => folder);
    expect(node({ ...found, folders: many(100) })).toMatchObject({ ok: true });
    expect(node({ ...found, folders: many(101) })).toMatchObject({ ok: false });
    for (const bad of [{ outside: -1 }, { outside: undefined }, { partial: undefined }])
      expect(node({ ...found, ...bad })).toMatchObject({ ok: false });
  });

  test("abuse case: nothing the cloud adds to its question gets through as a consent", () => {
    const query = { ...messages.cloudToNode["folders.query"], outside: true, consent: "allow" };
    const decoded = decodeCloudToNode(JSON.stringify(query));
    if (decoded.ok) expect(decoded.message).toEqual(messages.cloudToNode["folders.query"] as never);
  });
});
