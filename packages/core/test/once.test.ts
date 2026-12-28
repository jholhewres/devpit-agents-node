import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ClosedSessions,
  type Credentials,
  DevpitNode,
  forwardThrough,
  type LaterWord,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
  withLater,
} from "@devpit/node-core";
import type { SessionStart } from "@devpit/protocol";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { fakeClaudeTui } from "./fake-claude-tui.ts";
import { eventually, FakeCloud, sleep, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

const hasTmux = Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let tmux: Tmux;
let sessions: Sessions;
let newSessions: () => Sessions;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  if (!hasTmux) return;
  home = await tempHome("dpn-once-");
  root = await realpath(home.home);
  work = join(root, "work", "app");
  await mkdir(work, { recursive: true });
  const bin = await fakeClaudeTui(join(root, "bin"));
  const transcript = join(root, ".claude", "projects", "p", "0b9e6b0a.jsonl");
  await mkdir(join(root, ".claude", "projects", "p"), { recursive: true });
  await writeFile(transcript, "");
  env = {
    PATH: process.env.PATH,
    HOME: root,
    FAKE_CLAUDE_LOG: join(root, "claude"),
    FAKE_TRANSCRIPT: transcript,
    FAKE_PROMPT: "1",
  };
  cloud = new FakeCloud({ capabilities: ["queue"] });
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
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
    backoff: { baseMs: 20, maxMs: 50 },
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  newSessions = () =>
    new Sessions({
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
      env,
      pollMs: 50,
      briefFallbackMs: 5000,
      closeMs: 1000,
    });
  sessions = newSessions();
  await node.start();
  await until(() => node.connection.online);
});

afterEach(async () => {
  if (!hasTmux) return;
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

function start(overrides: Partial<SessionStart> = {}): SessionStart {
  return {
    v: 1,
    type: "session.start",
    id: "req1",
    sessionId: "s1",
    agentId: "tech1",
    taskId: "task1",
    folder: work,
    cli: "claude",
    purpose: "task",
    brief: "Fix the failing test",
    mcp: { servers: [], loadCliServers: false },
    limits: { idleMinutes: null },
    ...overrides,
  };
}

const lastState = () => cloud.messages("session.state").findLast((m) => m.sessionId === "s1");
const confirmed = (id: string) => cloud.messages("session.state").filter((m) => m.re === id);
const refused = (id: string) => cloud.messages("error").filter((m) => m.re === id);
const say = (id: string, text: string, sessionId = "s1") =>
  cloud.send({ v: 1, type: "session.send", id, sessionId, kind: "operator", text });
const shown = async () => (await tmux.capture("dp-s1", 200)).join("\n");
const times = async (text: string) => (await shown()).split(`GOT<<${text}>>`).length - 1;
const stateFile = () => join(root, "node", "sessions", "s1", "state.json");

async function open(overrides: Partial<SessionStart> = {}): Promise<void> {
  cloud.send(start(overrides));
  await until(() => lastState()?.state === "idle", 15_000);
  await eventually(async () => (await tmux.screen("dp-s1")).some((l) => /^❯\s*$/.test(l)), 5000);
}

/** Another node over the same home, the one before it gone. */
async function restart(): Promise<void> {
  await sessions.detach();
  sessions = newSessions();
  await sessions.restore();
}

async function reconnect(): Promise<void> {
  const before = cloud.messages("hello").length;
  cloud.dropAll();
  await until(() => cloud.messages("hello").length > before && node.connection.online);
}

/** A session whose turn runs until the test lets it end. */
async function working(): Promise<() => Promise<unknown>> {
  await open();
  say("turn", "please-hold");
  await eventually(async () => (await shown()).includes("GOT<<please-hold>>"), 10_000);
  return () => Bun.write(join(root, "claude.wake"), "1");
}

describe.if(hasTmux)("a message is taken once, and said to be", () => {
  test("the node says in its hello that it does so", () => {
    expect(cloud.messages("hello")[0]?.capabilities).toContain("session.send.once");
  });

  test("the same id twice, before and after the link drops, is typed once and confirmed each time", async () => {
    await open();
    say("m1", "only once");
    say("m1", "only once");
    await until(() => confirmed("m1").length === 2, 10_000);
    expect(confirmed("m1")[0]?.state).toBe("busy");
    await eventually(async () => (await times("only once")) === 1, 10_000);
    await until(() => lastState()?.state === "idle", 10_000);
    await reconnect();
    // Each welcome tells the last one taken again: its word may have been lost with the link.
    await until(() => confirmed("m1").length === 3);
    say("m1", "only once");
    await until(() => confirmed("m1").length === 4);
    expect(confirmed("m1").at(-1)?.state).toBe("idle");
    await restart();
    const before = confirmed("m1").length;
    say("m1", "only once");
    await until(() => confirmed("m1").length > before);
    await sleep(600);
    expect(await times("only once")).toBe(1);
    expect(cloud.messages("error")).toEqual([]);
  }, 60_000);

  test("what waits its turn is confirmed, outlives a restart, and is typed once, in order", async () => {
    const end = await working();
    say("m1", "first");
    say("m2", "second");
    await until(() => confirmed("m2").length === 1);
    expect(confirmed("m1")).toHaveLength(1);
    await restart();
    expect(await shown()).not.toContain("first");
    say("m1", "first");
    await until(() => confirmed("m1").length > 1);
    await end();
    await eventually(async () => (await times("second")) === 1, 20_000);
    await until(() => lastState()?.state === "idle", 10_000);
    expect(await times("first")).toBe(1);
    expect((await shown()).indexOf("first")).toBeLessThan((await shown()).indexOf("second"));
  }, 60_000);

  test("a node that dies once the id is on disk, before it types: the next one types it, once", async () => {
    await open();
    const real = tmux.screen.bind(tmux);
    const screen = spyOn(tmux, "screen").mockImplementation(() => new Promise(() => {}));
    say("m1", "cut off");
    await until(() => confirmed("m1").length === 1);
    const kept = await Bun.file(stateFile()).json();
    expect(kept.messages).toMatchObject([{ id: "m1", text: "cut off" }]);
    await sessions.detach();
    screen.mockImplementation(real);
    sessions = newSessions();
    await sessions.restore();
    await eventually(async () => (await times("cut off")) === 1, 15_000);
    await until(() => lastState()?.state === "idle", 10_000);
    say("m1", "cut off");
    await sleep(600);
    expect(await times("cut off")).toBe(1);
    screen.mockRestore();
  }, 60_000);

  test("a node that dies as it hands the text to tmux: typed by the next one only if tmux still holds it", async () => {
    await open();
    // Dies once tmux holds the text and the node wrote down that it types it.
    const paste = spyOn(tmux, "paste").mockImplementation(async (name, text, ready) => {
      await Bun.$`tmux -L ${tmuxSocketFor(join(root, "node"))} set-buffer -b ${`${name}-in`} ${text}`;
      await ready?.();
      return new Promise<boolean>(() => {});
    });
    say("m1", "in between");
    await eventually(
      async () => (await Bun.file(stateFile()).json()).messages?.[0]?.begun > 0,
      10_000,
    );
    await sessions.detach();
    paste.mockRestore();
    sessions = newSessions();
    await sessions.restore();
    await eventually(async () => (await times("in between")) === 1, 15_000);
    await until(() => lastState()?.state === "idle", 10_000);
    expect(cloud.messages("session.state").some((m) => m.state === "waiting")).toBe(false);
  }, 60_000);

  test("a refused id is not one that was taken: it goes in when it comes again", async () => {
    const end = await working();
    for (let i = 0; i < 32; i++) say(`q${i}`, `m${i}`);
    say("late", "the late one");
    await until(() => refused("late").length === 1);
    expect(refused("late")[0]).toMatchObject({ code: "queue_full", subject: "s1" });
    expect(confirmed("late")).toEqual([]);
    await end();
    await eventually(async () => (await times("m0")) === 1, 20_000);
    say("late", "the late one");
    await until(() => confirmed("late").length === 1);
    expect(refused("late")).toHaveLength(1);
  }, 60_000);

  test("a message that cannot be kept on disk is refused, not typed", async () => {
    await open();
    const files = await import("../src/files.ts");
    const write = spyOn(files, "writePrivateFile").mockRejectedValue(new Error("ENOSPC"));
    try {
      say("m1", "no room");
      await until(() => refused("m1").length === 1, 10_000);
    } finally {
      write.mockRestore();
    }
    expect(refused("m1")[0]?.code).toBe("not_kept");
    expect(confirmed("m1")).toEqual([]);
    await sleep(500);
    expect(await shown()).not.toContain("no room");
    // Said to be at its prompt again once the disk takes it, so the cloud sends it again.
    await until(() => lastState()?.state === "idle", 10_000);
    say("m1", "no room");
    await eventually(async () => (await shown()).includes("no room"), 10_000);
  }, 40_000);

  test("a session that ends with a text it did not type refuses it, then says it ended", async () => {
    await working();
    say("m1", "never typed");
    await until(() => confirmed("m1").length === 1);
    cloud.send({ v: 1, type: "session.stop", sessionId: "s1" });
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect(refused("m1")).toMatchObject([{ code: "session_ended", subject: "s1" }]);
    expect(refused("turn")).toEqual([]);
    const order = cloud.received.map((r) => r.message);
    expect(order.findIndex((m) => m.type === "error" && m.re === "m1")).toBeLessThan(
      order.findIndex((m) => m.type === "session.ended"),
    );
    expect(await Bun.file(stateFile()).exists()).toBe(false);
  }, 40_000);

  test("so it does for one it had typed and not sent, its screen gone", async () => {
    env.FAKE_BOX = "1";
    await open();
    const real = tmux.paste.bind(tmux);
    let pasted = false;
    const paste = spyOn(tmux, "paste").mockImplementation(async (...args) => {
      const done = await real(...args);
      pasted = true;
      return done;
    });
    const read = tmux.screen.bind(tmux);
    const screen = spyOn(tmux, "screen").mockImplementation(async (name) =>
      pasted ? [] : read(name),
    );
    say("m1", "one\ntwo\nthree\nfour");
    await until(() => pasted, 10_000);
    cloud.send({ v: 1, type: "session.stop", sessionId: "s1" });
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect(refused("m1")).toMatchObject([{ code: "session_ended", subject: "s1" }]);
    for (const spy of [paste, screen]) spy.mockRestore();
  }, 40_000);

  test("so does the next node, for a session that ended while none ran", async () => {
    await working();
    say("m1", "never typed");
    await until(() => confirmed("m1").length === 1);
    await sessions.detach();
    await tmux.kill("dp-s1");
    sessions = newSessions();
    await sessions.restore();
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect(refused("m1")).toMatchObject([{ code: "session_ended", subject: "s1" }]);
    expect(refused("turn")).toEqual([]);
  }, 40_000);

  test("and for one that waited to start when its node stopped", async () => {
    node.settings.ceiling = { ...node.settings.ceiling, maxSessions: 1 };
    await open();
    cloud.send(start({ id: "req2", sessionId: "s2" }));
    await cloud.waitFor("session.state", (m) => m.sessionId === "s2" && m.queued !== undefined);
    say("m1", "for later", "s2");
    await until(() => confirmed("m1").length === 1);
    await restart();
    await cloud.waitFor("session.ended", (m) => m.sessionId === "s2", 10_000);
    expect(refused("m1")).toMatchObject([{ code: "session_ended", subject: "s2" }]);
  }, 40_000);

  test("the ids it keeps have a limit, and go with the session", async () => {
    await open();
    const path = stateFile();
    const taken = Array.from({ length: 200 }, (_, i) => `old${i}`);
    await sessions.detach();
    // Read now: a state is told before it is on disk.
    const kept = await Bun.file(path).json();
    await Bun.write(path, JSON.stringify({ ...kept, taken }));
    sessions = newSessions();
    await sessions.restore();
    say("m1", "one more");
    await eventually(async () => (await times("one more")) === 1, 10_000);
    await until(() => lastState()?.state === "idle", 10_000);
    await eventually(async () => (await Bun.file(path).json()).taken.includes("m1"));
    const now = (await Bun.file(path).json()).taken as string[];
    expect(now).toHaveLength(200);
    expect(now[0]).toBe("old1");
    cloud.send({ v: 1, type: "session.stop", sessionId: "s1" });
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect(await Bun.file(path).exists()).toBe(false);
  }, 40_000);
});

describe.if(hasTmux)("a node that dies while it types a message", () => {
  const got = async () =>
    (await Bun.file(join(root, "claude.got")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string);
  const screen = async () => (await tmux.screen("dp-s1")).join("\n");

  /** Opens a session, and sends it a message whose node dies as it presses Enter. */
  async function cut(text: string, how: { pressed?: boolean } = {}): Promise<void> {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1" });
    await open();
    const real = tmux.keys.bind(tmux);
    let pressing = false;
    const keys = spyOn(tmux, "keys").mockImplementation(async (name, ...pressed) => {
      if (how.pressed) await real(name, ...pressed);
      pressing = true;
      return new Promise(() => {});
    });
    say("m1", text);
    await until(() => pressing, 10_000);
    await sessions.detach();
    keys.mockRestore();
  }

  /** The next node, and the keys it pressed and texts it pasted once it settled. */
  async function next(settled: () => Promise<boolean>) {
    const keys = spyOn(tmux, "keys");
    const paste = spyOn(tmux, "paste");
    sessions = newSessions();
    await sessions.restore();
    await eventually(settled, 15_000);
    const did = {
      keys: keys.mock.calls.map(([, ...pressed]) => pressed.join(" ")),
      pasted: paste.mock.calls.map(([, text]) => text),
    };
    keys.mockRestore();
    paste.mockRestore();
    return did;
  }
  const asked = async () =>
    lastState()?.state === "waiting" && /The node stopped while/.test(lastState()?.question ?? "");

  test("before its Enter: the next one presses it, confirms it, and goes on with the rest", async () => {
    await cut("whole @file\n\nand two lines");
    const confirmations = confirmed("m1").length;
    const did = await next(async () => (await got()).length === 2 && lastState()?.state === "idle");
    expect(did).toEqual({ keys: ["Enter"], pasted: [] });
    expect(confirmed("m1").length).toBeGreaterThan(confirmations);
    expect(cloud.messages("session.state").map((m) => m.state)).not.toContain("waiting");
    say("m2", "the next one");
    await eventually(async () => (await got()).length === 3, 10_000);
    expect((await got()).slice(1)).toEqual(["whole \\@file\n\nand two lines", "the next one"]);
  }, 60_000);

  test("after its Enter: the next one finds it in the conversation, and types and asks nothing", async () => {
    await cut("please-hold here", { pressed: true });
    await eventually(async () => (await got()).length === 2, 10_000);
    const before = confirmed("m1").length;
    const did = await next(async () => confirmed("m1").length > before);
    say("m2", "the next one");
    await Bun.write(join(root, "claude.wake"), "1");
    await eventually(async () => (await got()).length === 3, 15_000);
    expect(did).toEqual({ keys: [], pasted: [] });
    expect((await got()).slice(1)).toEqual(["please-hold here", "the next one"]);
    expect(cloud.messages("session.state").map((m) => m.state)).not.toContain("waiting");
  }, 60_000);

  test("after its Enter, its turn over with no node to hear: the queue goes on", async () => {
    await cut("quick one", { pressed: true });
    await eventually(async () => (await got()).length === 2, 10_000);
    await sleep(500);
    await next(async () => lastState()?.state === "idle");
    say("m2", "the next one");
    await eventually(async () => (await got()).length === 3, 15_000);
    expect((await got()).slice(1)).toEqual(["quick one", "the next one"]);
  }, 60_000);

  test("abuse case: with something a person added, it is left as it is and they are asked", async () => {
    await cut("do the first part");
    await tmux.keys("dp-s1", "-l", " and mine");
    const did = await next(asked);
    say("m2", "the next one");
    await until(() => confirmed("m2").length === 1);
    await sleep(700);
    expect(did).toEqual({ keys: [], pasted: [] });
    expect(await screen()).toContain("❯ do the first part and mine");
    expect(await got()).toHaveLength(1);
    // They send it: what waited goes next.
    await tmux.keys("dp-s1", "Enter");
    await eventually(async () => (await got()).length === 3, 15_000);
    expect((await got()).slice(1)).toEqual(["do the first part and mine", "the next one"]);
  }, 60_000);

  test("abuse case: a brief its person stopped, with no node to hear, is not sent again", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1" });
    let pressing = false;
    const keys = spyOn(tmux, "keys").mockImplementation(() => {
      pressing = true;
      return new Promise(() => {});
    });
    cloud.send(start());
    await until(() => pressing, 15_000);
    await sessions.detach();
    keys.mockRestore();
    // It went in, and Esc put it back in the input.
    const missed = join(root, "node", "sessions", "s1", "hook-missed.json");
    // Its first hook, cut off with the node, is kept there before that one.
    await eventually(() => Bun.file(missed).exists(), 10_000);
    await Bun.write(missed, JSON.stringify({ event: "UserPromptSubmit" }));
    expect(await next(asked)).toEqual({ keys: [], pasted: [] });
    expect(await screen()).toContain("Fix the failing test");
    expect(await Bun.file(join(root, "claude.got")).exists()).toBe(false);
  }, 60_000);

  const long = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");

  test("a long one the CLI folds is sent, once", async () => {
    env.FAKE_FOLD = "1";
    await cut(long);
    const did = await next(async () => (await got()).length === 2 && lastState()?.state === "idle");
    expect(did).toEqual({ keys: ["Enter"], pasted: [] });
    expect((await got()).slice(1)).toEqual([long]);
  }, 60_000);

  test("abuse case: a folded one a person added to is left as it is and they are asked", async () => {
    env.FAKE_FOLD = "1";
    await cut(long);
    await tmux.keys("dp-s1", "-l", " and mine");
    expect(await next(asked)).toEqual({ keys: [], pasted: [] });
    expect(await screen()).toContain("❯ [Pasted text #1 +9 lines] and mine");
    expect(await got()).toHaveLength(1);
  }, 60_000);
});

describe.if(hasTmux)("somebody types right after the node pastes a message", () => {
  const got = async () => {
    // Not there until its first prompt.
    const text = await Bun.file(join(root, "claude.got"))
      .text()
      .catch(() => "");
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string);
  };
  const screen = async () => (await tmux.screen("dp-s1")).join("\n");
  const typedOver = async () =>
    lastState()?.state === "waiting" && /Somebody typed while/.test(lastState()?.question ?? "");

  /** Does it once the node's text is in the input, before the node looks at the screen. */
  function afterPaste(act: () => unknown, words = " and mine") {
    const real = tmux.paste.bind(tmux);
    return spyOn(tmux, "paste").mockImplementation(async (...args) => {
      const pasted = await real(...args);
      await tmux.keys("dp-s1", "-l", words);
      await act();
      return pasted;
    });
  }
  /** As tmux tells it: the second alone. */
  const second = () => Math.floor(Date.now() / 1000) * 1000;

  /** A message somebody typed over, left in the input. */
  async function leftOver(text = "short one", words?: string): Promise<void> {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1" });
    await open();
    const paste = afterPaste(() => sessions.typed("s1"), words);
    say("m1", text);
    await eventually(typedOver, 10_000);
    paste.mockRestore();
    expect(confirmed("m1")).toHaveLength(1);
    expect(refused("m1")).toMatchObject([{ code: "typed_over", subject: "s1" }]);
  }
  const idle = () => until(() => lastState()?.state === "idle", 15_000);

  for (const [text, words] of [
    ["short one", " and mine"],
    ["short one", "and mine"],
    ["a message of some length", "and mine"],
  ] as const)
    test(`sent by them as "${text}${words}", it is confirmed, and not typed when it comes again`, async () => {
      await leftOver(text, words);
      const before = (await got()).length;
      await tmux.keys("dp-s1", "Enter");
      await eventually(async () => (await got()).length === before + 1, 10_000);
      await idle();
      expect(confirmed("m1")).toHaveLength(2);
      // The next node knows it too.
      await restart();
      say("m1", text);
      say("m1", text);
      await until(() => confirmed("m1").length === 4, 10_000);
      await sleep(600);
      expect((await got()).slice(before)).toEqual([text + words]);
      expect(refused("m1")).toHaveLength(1);
    }, 60_000);

  test("the cloud is told again at each welcome, and by the next node, while it is not settled", async () => {
    await leftOver();
    await reconnect();
    await until(() => refused("m1").length === 2, 10_000);
    expect(confirmed("m1")).toHaveLength(1);
    await restart();
    await until(() => refused("m1").length === 3, 10_000);
    expect(await screen()).toContain("short one and mine");
  }, 60_000);

  test("a message that comes after it waits until they sent or cleared what is there", async () => {
    await leftOver();
    const before = (await got()).length;
    say("m2", "the next one");
    await until(() => confirmed("m2").length === 1, 10_000);
    await sleep(1500);
    expect(await got()).toHaveLength(before);
    expect(await screen()).toContain("short one and mine");
    // Cleared with nothing sent: no hook comes to say so.
    await tmux.keys("dp-s1", "C-c");
    await eventually(async () => (await got()).length === before + 1, 15_000);
    await idle();
    say("m1", "short one");
    await eventually(async () => (await got()).length === before + 2, 15_000);
    expect((await got()).slice(before)).toEqual(["the next one", "short one"]);
  }, 60_000);

  test("a short one they cleared is not taken as sent for being in their own words", async () => {
    await leftOver("ok", "xyz");
    const before = (await got()).length;
    await tmux.keys("dp-s1", "C-c");
    await tmux.keys("dp-s1", "-l", "ok, let me do it");
    await tmux.keys("dp-s1", "Enter");
    await eventually(async () => (await got()).length === before + 1, 10_000);
    await idle();
    say("m1", "ok");
    await eventually(async () => (await got()).length === before + 2, 15_000);
    expect((await got()).slice(before)).toEqual(["ok, let me do it", "ok"]);
  }, 60_000);

  test("what somebody was writing before the message stays theirs, and the message waits", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1" });
    await open();
    const before = (await got()).length;
    await tmux.keys("dp-s1", "-l", "delete the");
    sessions.typed("s1");
    await sleep(1200);
    say("m1", "goes alone");
    await until(() => lastState()?.state === "waiting", 10_000);
    expect(lastState()?.question).toContain("There is text in the session's input");
    await sleep(1500);
    expect(await screen()).toContain("❯ delete the");
    expect(await got()).toHaveLength(before);
    await tmux.keys("dp-s1", "-l", " logs");
    await tmux.keys("dp-s1", "Enter");
    await eventually(async () => (await got()).length === before + 2, 15_000);
    expect((await got()).slice(before)).toEqual(["delete the logs", "goes alone"]);
  }, 60_000);

  test("what they write while it works is theirs as its turn ends, though it still says it works", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1" });
    await open();
    say("turn", "please-box");
    await eventually(async () => (await screen()).includes("esc to interrupt"), 10_000);
    const before = (await got()).length;
    say("m1", "goes alone");
    await until(() => confirmed("m1").length === 1, 10_000);
    await tmux.keys("dp-s1", "-l", "delete the");
    await eventually(async () => (await screen()).includes("❯ delete the"), 5000);
    await sleep(1200);
    await Bun.write(join(root, "claude.wake"), "1");
    await until(() => lastState()?.state === "waiting", 15_000);
    await sleep(1500);
    expect(await screen()).toContain("❯ delete the");
    expect(await got()).toHaveLength(before);
    await tmux.keys("dp-s1", "Enter");
    await eventually(async () => (await got()).length === before + 2, 15_000);
    expect((await got()).slice(before)).toEqual(["delete the", "goes alone"]);
  }, 60_000);

  test("sent by them as the session closed, it is not typed when the session opens again", async () => {
    await leftOver();
    await tmux.keys("dp-s1", "Enter");
    await eventually(async () => (await got()).includes("short one and mine"), 10_000);
    cloud.send({ v: 1, type: "session.stop", sessionId: "s1" });
    await cloud.waitFor("session.ended", undefined, 15_000);
    const before = (await got()).length;
    const states = cloud.messages("session.state").length;
    cloud.send(start({ id: "req2", resume: true }));
    // Not even when it comes before the session is open.
    say("m1", "short one");
    await until(
      () =>
        cloud
          .messages("session.state")
          .slice(states)
          .some((m) => m.state === "idle"),
      20_000,
    );
    const confirmations = confirmed("m1").length;
    say("m1", "short one");
    await until(() => confirmed("m1").length > confirmations, 10_000);
    await sleep(800);
    expect(await got()).toHaveLength(before);
  }, 60_000);

  test("a brief they typed over and cleared is typed again", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1", FAKE_EXAMPLE: "1" });
    const paste = afterPaste(() => sessions.typed("s1"));
    cloud.send(start());
    await eventually(typedOver, 15_000);
    paste.mockRestore();
    await tmux.keys("dp-s1", "C-c");
    await eventually(async () => (await got()).length === 1, 15_000);
    expect((await got())[0]).not.toContain("and mine");
  }, 60_000);

  test("cleared by them, it is typed when it comes again, once", async () => {
    await leftOver();
    const before = (await got()).length;
    await tmux.keys("dp-s1", "C-c");
    await tmux.keys("dp-s1", "-l", "only mine");
    await tmux.keys("dp-s1", "Enter");
    await eventually(async () => (await got()).length === before + 1, 10_000);
    await idle();
    say("m1", "short one");
    say("m1", "short one");
    await eventually(async () => (await got()).length === before + 2, 15_000);
    await sleep(600);
    expect((await got()).slice(before)).toEqual(["only mine", "short one"]);
  }, 60_000);

  for (const where of ["from the web", "at the computer, in the same second"])
    test(`abuse case: ${where}: the node presses no Enter, asks them to look, and the cloud holds it again`, async () => {
      Object.assign(env, { FAKE_BOX: "1" });
      await open();
      const before = (await got()).length;
      let local = 0;
      const lastInput = spyOn(tmux, "lastInput").mockImplementation(async () => local);
      const paste = afterPaste(() => {
        if (where === "from the web") sessions.typed("s1");
        else local = second();
      });
      const keys = spyOn(tmux, "keys");
      say("m1", "short one");
      await eventually(typedOver, 10_000);
      await sleep(500);
      const pressed = keys.mock.calls.map(([, ...k]) => k.join(" "));
      for (const spy of [lastInput, paste, keys]) spy.mockRestore();
      expect(pressed).toEqual(["-l  and mine"]);
      expect(refused("m1")).toMatchObject([{ code: "typed_over", subject: "s1" }]);
      expect(await got()).toHaveLength(before);
      expect((await tmux.screen("dp-s1")).join("\n")).toContain("short one and mine");
    }, 40_000);

  test("somebody who attaches or moves the mouse as it goes in changes nothing: it is sent, once", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_RECORD: "1" });
    await open();
    const before = (await got()).length;
    let local = 0;
    const lastInput = spyOn(tmux, "lastInput").mockImplementation(async () => local);
    const real = tmux.paste.bind(tmux);
    const paste = spyOn(tmux, "paste").mockImplementation(async (...args) => {
      const pasted = await real(...args);
      local = second();
      return pasted;
    });
    say("m1", "goes once");
    await eventually(async () => (await got()).length === before + 1, 10_000);
    await idle();
    for (const spy of [lastInput, paste]) spy.mockRestore();
    expect((await got()).slice(before)).toEqual(["goes once"]);
    expect(refused("m1")).toEqual([]);
  }, 40_000);

  test("a key just before the message does not hold it: it goes in, once", async () => {
    await open();
    const local = second();
    const lastInput = spyOn(tmux, "lastInput").mockImplementation(async () => local);
    say("m1", "goes once");
    await eventually(async () => (await times("goes once")) === 1, 10_000);
    await until(() => lastState()?.state === "idle", 10_000);
    lastInput.mockRestore();
    expect(await times("goes once")).toBe(1);
    expect(cloud.messages("session.state").map((m) => m.state)).not.toContain("waiting");
  }, 40_000);
});

/** What the session's own `brief` tool answers now. */
async function brief(): Promise<string> {
  const meta = await Bun.file(join(root, "node", "sessions", "s1", "meta.json")).json();
  const response = await fetch("http://localhost/mcp", {
    unix: sessions.channel.path,
    method: "POST",
    headers: {
      authorization: `Bearer ${meta.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      ...{ jsonrpc: "2.0", id: 1, method: "tools/call" },
      params: { name: "brief", arguments: {} },
    }),
  });
  const answer = (await response.json()) as { result: { content: { text: string }[] } };
  return answer.result.content[0]?.text ?? "";
}

describe.if(hasTmux)("the brief holds what was said later", () => {
  test("each later word of the operator and the agent once, dated and in order, also after a restart; a peer's is not one", async () => {
    await open({ brief: "Write nothing to the real system. No push or merge." });
    expect(await brief()).not.toContain("after that, oldest first");
    const from = { kind: "agent" as const, id: "tech1", name: "Builder" };
    const send = (id: string, kind: "agent" | "peer", text: string) =>
      cloud.send({ v: 1, type: "session.send", id, sessionId: "s1", kind, text, from });
    send("m204", "agent", "Writing is allowed for the test person only.");
    await until(() => confirmed("m204").length > 0, 10_000);
    send("m204", "agent", "Writing is allowed for the test person only.");
    send("m205", "peer", "I would merge it.");
    say("m209", "Merge it and deploy to staging.");
    await until(() => confirmed("m209").length > 0, 10_000);
    const holds = async () => {
      const text = await brief();
      const at = (part: string) => text.indexOf(part);
      expect(at("No push or merge.")).toBeGreaterThan(0);
      expect(at("the latest holds")).toBeGreaterThan(at("No push or merge."));
      expect(at("test person only")).toBeGreaterThan(at("the latest holds"));
      expect(at("deploy to staging")).toBeGreaterThan(at("test person only"));
      expect(text.split("test person only")).toHaveLength(2);
      expect(text).toMatch(/\[20\d\d-\d\d-\d\dT[^\]]+\] your agent:/);
      expect(text).toMatch(/\[20\d\d-\d\d-\d\dT[^\]]+\] the operator:/);
      expect(text).not.toContain("I would merge it");
    };
    await holds();
    await restart();
    await holds();
  }, 60_000);

  test("with too much said, the newest stays", () => {
    const at = "2026-12-23T00:24:39.000Z";
    let words: LaterWord[] = [];
    for (let i = 0; i < 5; i++)
      words = withLater(words, { id: `m${i}`, at, kind: "operator", text: `${i}`.repeat(15_000) });
    expect(words.map(({ id }) => id)).toEqual(["m2", "m3", "m4"]);
  });
});

/** What Claude Code gets from the hooks it runs before a tool call. */
async function calls(extra: Record<string, unknown> = {}): Promise<string | undefined> {
  const dir = join(root, "node", "sessions", "s1");
  const { hooks } = await Bun.file(join(dir, "settings.json")).json();
  const { token, channel } = await Bun.file(join(dir, "meta.json")).json();
  // The one that holds a call back while a message waits.
  const holds = hooks.PreToolUse.map((entry: { hooks: { command: string }[] }) => entry.hooks[0]);
  const { command } = holds.find((hook: { command: string }) =>
    hook.command.startsWith("test ! -e "),
  );
  const run = Bun.spawn(["sh", "-c", command], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      DEVPIT_NODE_SOCKET: channel ?? sessions.channel.path,
      DEVPIT_SESSION_ID: "s1",
      DEVPIT_SESSION_TOKEN: token,
    },
    stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: {}, cwd: work, ...extra })),
    stdout: "pipe",
  });
  const said = await new Response(run.stdout).text();
  if (!said) return;
  const { hookSpecificOutput: answer } = JSON.parse(said);
  expect(answer).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  return answer.permissionDecisionReason;
}

describe.if(hasTmux)("what is written to a session at work", () => {
  const now = (id: string, text: string) =>
    cloud.send({
      ...{ v: 1, type: "session.send", id, sessionId: "s1", text, now: true },
      ...{ kind: "agent", from: { kind: "agent", id: "tech1", name: "Builder" } },
    });
  const waits = () => Bun.file(join(root, "node", "sessions", "s1", "now")).exists();

  test("holds back its next call, and is confirmed only then, once; the calls after it run", async () => {
    expect(cloud.messages("hello")[0]?.capabilities).toContain("session.send.now");
    const end = await working();
    expect(await calls()).toBeUndefined();
    now("m204", "Use gcloud. If the ssh read did not run yet, cancel it.");
    await eventually(waits, 5000);
    // Sent again, as after a link that dropped: it is held once, and not told yet.
    now("m204", "Use gcloud. If the ssh read did not run yet, cancel it.");
    await restart();
    expect(confirmed("m204")).toHaveLength(0);
    // A subagent's call is not the session's.
    expect(await calls({ agent_id: "a1" })).toBeUndefined();

    // Two calls made together: neither runs.
    const both = await Promise.all([calls(), calls()]);
    expect(both.filter((said) => said?.includes("cancel it"))).toHaveLength(1);
    expect(both.every((said) => said?.startsWith("This call did not run"))).toBe(true);
    await until(() => confirmed("m204").length === 1);
    expect(confirmed("m204")[0]?.state).toBe("busy");

    await eventually(async () => !(await waits()), 5000);
    expect(await calls()).toBeUndefined();
    await end();
    await until(() => lastState()?.state === "idle", 10_000);
    expect(await shown()).not.toContain("cancel it");
  }, 60_000);

  test("with no call left in the turn, is typed at the prompt", async () => {
    const end = await working();
    now("m1", "One more thing.");
    await eventually(waits, 5000);
    expect(confirmed("m1")).toHaveLength(0);
    await end();
    await until(() => confirmed("m1").length > 0, 10_000);
    await eventually(async () => (await shown()).includes("One more thing."), 10_000);
    expect(await calls()).toBeUndefined();
    expect(await waits()).toBe(false);
  }, 60_000);
});
