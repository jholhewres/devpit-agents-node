import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  link as hardLink,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type Closed,
  ClosedSessions,
  type Credentials,
  closeSurely,
  DevpitNode,
  forwardThrough,
  keepRoot,
  leftBy,
  leftRunning,
  McpServer,
  nameOf,
  nodePaths,
  PaneSilent,
  type Proc,
  ProfileUnavailable,
  processes,
  type Root,
  rootOf,
  SecretStore,
  SessionChannel,
  Sessions,
  streamLogger,
  Tmux,
  tmuxSocketFor,
  writePrivateFile,
} from "@devpit/node-core";
import type { SessionSend, SessionStart } from "@devpit/protocol";
import { ToolRefresh } from "../src/claude/tool-refresh.ts";
import { processTools } from "../src/mcp/server.ts";
import { PermissionPolicy } from "../src/sessions/permissions.ts";
import { fakeClaudeTui } from "./fake-claude-tui.ts";
import { eventually, FakeCloud, sleep, until } from "./fake-cloud.ts";
import { MENUS } from "./fixtures-menus.ts";
import { tempHome } from "./helpers.ts";

const hasTmux = Bun.which("tmux") !== null;
const linux = process.platform === "linux";
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let tmux: Tmux;
let sessions: Sessions;
/** Another node over the same home, as after a restart. */
let newSessions: (keptOpenMinutes?: number) => Sessions;
let env: Record<string, string | undefined>;
let logged: string[];
let transcript: string;
/** The Claude Code profiles that can be used, by name. */
let usable: Record<string, string>;
/** Every process a test started, so none outlives it. */
let started: number[];

beforeEach(async () => {
  if (!hasTmux) return;
  logged = [];
  started = [];
  usable = {};
  home = await tempHome("dpn-life-");
  root = await realpath(home.home);
  work = join(root, "work", "app");
  await mkdir(work, { recursive: true });
  transcript = join(root, ".claude", "projects", "p", "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0001.jsonl");
  await mkdir(dirname(transcript), { recursive: true });
  await Bun.write(transcript, "");
  const bin = await fakeClaudeTui(join(root, "bin"));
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
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  newSessions = (keptOpenMinutes) =>
    new Sessions({
      node,
      mcp,
      tmux,
      secrets: new SecretStore(paths.secrets),
      sessionsDir: paths.sessions,
      closed: new ClosedSessions(paths.closedSessions),
      toolRefresh: new ToolRefresh(paths.toolRefresh),
      permissions: new PermissionPolicy(paths.permissions),
      accountId: "acc1",
      nodeId: "n1",
      claudeBin: () => bin,
      profiles: {
        choose: async (names) => {
          const name = names.find((n) => usable[n]);
          const configDir = name && usable[name];
          if (!configDir) throw new ProfileUnavailable("none");
          return { profile: name, configDir, env: { ...env, CLAUDE_CONFIG_DIR: configDir } };
        },
      },
      hookCommand: [process.execPath, daemonMain, "hook"],
      proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
      env,
      pollMs: 50,
      briefFallbackMs: 5000,
      // A limit of 5 minutes passes in one second.
      minuteMs: 200,
      closeMs: 1000,
      keptOpenMinutes,
      logger: streamLogger((line) => logged.push(line), "debug"),
    });
  sessions = newSessions();
  await node.start();
  await until(() => node.connection.online);
});

afterEach(async () => {
  if (!hasTmux) return;
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  mcp.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

const NEVER = { idleMinutes: null };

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
    limits: NEVER,
    ...overrides,
  };
}

/** Waits until the last prompt the fake CLI took is `text`: its box, drawn again, wipes what it said of it. */
const took = (text: string) =>
  eventually(async () => {
    const got = await Bun.file(join(root, "claude.got"))
      .text()
      .catch(() => "");
    return got.trimEnd().split("\n").at(-1) === JSON.stringify(text);
  });

const states = () => cloud.messages("session.state").filter((m) => m.sessionId === "s1");
const lastState = () => states().at(-1)?.state;

/** Opens the session and waits until its first turn is over. */
async function open(overrides: Partial<SessionStart> = {}): Promise<void> {
  cloud.send(start(overrides));
  await until(() => lastState() === "idle", 15_000);
  // The pane's input line is drawn once the turn's hook returned.
  await eventually(async () => (await tmux.screen("dp-s1")).some((l) => /^❯\s*$/.test(l)), 5000);
}

/** One that ended is not running, even before its parent took note. */
const running = (pid: number) => rootOf(pid) !== undefined;

/** The fake CLI's pid, then what it started, in the order FAKE_CHILDREN names them. */
async function pids(): Promise<number[]> {
  const text = await Bun.file(join(root, "claude.pids")).text();
  started = text.split("\n").map(Number);
  return started;
}

/** Every end the cloud was told of, once it heard of one. */
async function allEnded() {
  await cloud.waitFor("session.ended", undefined, 10_000);
  return cloud.messages("session.ended");
}

const stop = (reason?: "done" | "idle" | "operator") =>
  cloud.send({ v: 1, type: "session.stop", sessionId: "s1", ...(reason ? { reason } : {}) });

describe.if(hasTmux)("a session stopped in the middle of its turn", () => {
  test("its CLI writes down what it had said before it ends, so opened again it goes on from there", async () => {
    await open();
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "operator",
      text: "please-work",
    });
    await took("please-work");
    await until(() => lastState() === "busy");
    stop("operator");
    expect(await allEnded()).toMatchObject([{ sessionId: "s1", reason: "stopped" }]);
    expect(await Bun.file(transcript).text()).toContain("[Request interrupted by user]");
    expect(await tmux.list()).toEqual([]);
  }, 40_000);

  const works = async () => {
    await open();
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "operator",
      text: "please-work",
    });
    await took("please-work");
    await until(() => lastState() === "busy");
  };

  test("a draft in its input, which hides that it works, changes nothing of that", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_ANSWERS: "1" });
    await works();
    await tmux.paste("dp-s1", "half a thought");
    await eventually(async () =>
      (await tmux.screen("dp-s1")).some((l) => l.includes("half a thought")),
    );
    stop("operator");
    await allEnded();
    expect(await Bun.file(transcript).text()).toContain("[Request interrupted by user]");
  }, 40_000);

  test("an Esc that only closed a view of its own is pressed once more", async () => {
    Object.assign(env, { FAKE_BOX: "1", FAKE_ANSWERS: "1", FAKE_VIEW: "1" });
    await works();
    await tmux.paste("dp-s1", "half a thought");
    stop("operator");
    await allEnded();
    expect(await Bun.file(transcript).text()).toContain("[Request interrupted by user]");
  }, 40_000);

  test("one that takes a prompt it held once it is stopped is ended before that prompt runs", async () => {
    env.FAKE_QUEUED = "and the lint";
    await works();
    const at = Date.now();
    stop("operator");
    await allEnded();
    expect(await Bun.file(transcript).text()).toContain("and the lint");
    expect(Date.now() - at).toBeLessThan(1500);
  }, 40_000);

  test("one at its prompt, and one that asks for a permission, get no Esc", async () => {
    await open();
    const keys = spyOn(tmux, "keys");
    stop("operator");
    await allEnded();
    expect(keys.mock.calls.flat()).not.toContain("Escape");
    cloud.send(start({ id: "req2", sessionId: "s2", brief: "please-permission" }));
    await until(
      () => cloud.messages("session.state").some((m) => m.sessionId === "s2" && m.ask),
      15_000,
    );
    cloud.send({ v: 1, type: "session.stop", sessionId: "s2" });
    await cloud.waitFor("session.ended", (m) => m.sessionId === "s2", 15_000);
    expect(keys.mock.calls.flat()).not.toContain("Escape");
    keys.mockRestore();
  }, 40_000);
});

describe.if(hasTmux)("a session that waits for a place", () => {
  const of = (id: string) => cloud.messages("session.state").filter((m) => m.sessionId === id);
  /** A node that takes one session, taken by s1; s2 waits. */
  async function full(overrides: Partial<SessionStart> = {}): Promise<void> {
    node.settings.ceiling = { ...node.settings.ceiling, maxSessions: 1 };
    await open();
    cloud.send(start({ id: "req2", sessionId: "s2", ...overrides }));
    await until(() => of("s2").length > 0);
    expect(of("s2")[0]).toMatchObject({ state: "starting", queued: { reason: "limit", ahead: 0 } });
  }

  test("it starts when one closes, with what was sent to it meanwhile", async () => {
    await full();
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s2",
      kind: "operator",
      text: "and the lint",
    });
    expect(await tmux.list()).toEqual(["dp-s1"]);
    stop("operator");
    await until(() => of("s2").at(-1)?.state === "idle", 15_000);
    expect(of("s2").filter((m) => m.queued)).toHaveLength(1);
    await eventually(
      async () => (await tmux.screen("dp-s2")).join("\n").includes("and the lint"),
      10_000,
    );
  }, 40_000);

  test("it holds only so much text while it waits", async () => {
    await full();
    const say = (id: string, size: number) =>
      cloud.send({
        v: 1,
        type: "session.send",
        id,
        sessionId: "s2",
        kind: "operator",
        text: "x".repeat(size),
      });
    for (const id of ["m1", "m2"]) say(id, 30_000);
    say("m3", 30_000);
    expect((await cloud.waitFor("error", (m) => m.re === "m3")).code).toBe("queue_full");
    say("m4", 1000);
    await sleep(300);
    expect(cloud.messages("error").map((m) => m.re)).toEqual(["m3"]);
  }, 40_000);

  test("one that is stopped while it waits never starts, and says it ended", async () => {
    await full();
    cloud.send({ v: 1, type: "session.stop", sessionId: "s2" });
    const ended = await cloud.waitFor("session.ended", (m) => m.sessionId === "s2");
    expect(ended.reason).toBe("stopped");
    stop("operator");
    await cloud.waitFor("session.ended", (m) => m.sessionId === "s1", 15_000);
    await sleep(500);
    expect(await tmux.list()).toEqual([]);
    expect(await Bun.file(join(root, "node", "sessions", "s2")).exists()).toBe(false);
    expect(
      (await readdir(join(root, "node", "sessions"))).filter((n) => !n.startsWith(".")),
    ).toEqual([]);
  }, 40_000);

  test("abuse case: a folder taken off the allow-list while it waits is not opened", async () => {
    const other = join(root, "work", "other");
    await mkdir(other);
    await node.allowList.add(other);
    await full({ folder: other });
    await node.allowList.remove(other);
    stop("operator");
    await until(() => of("s2").at(-1)?.state === "error" || ended("s2") > 0, 15_000);
    await sleep(500);
    expect(await tmux.list()).toEqual([]);
  }, 40_000);

  const ended = (id: string) =>
    cloud.messages("session.ended").filter((m) => m.sessionId === id).length;

  test("a node that stops meanwhile: the next one says it was lost, and opens nothing", async () => {
    await full();
    await eventually(() => Bun.file(join(root, "node", "sessions", "s2", "waits")).exists());
    await sessions.detach();
    const again = newSessions();
    await again.restore();
    const lost = await cloud.waitFor("session.ended", (m) => m.sessionId === "s2");
    expect(lost.reason).toBe("lost");
    expect(await tmux.list()).toEqual(["dp-s1"]);
    expect(await Bun.file(join(root, "node", "sessions", "s2", "waits")).exists()).toBe(false);
    await again.detach();
  }, 40_000);
});

describe.if(hasTmux)("a session's end", () => {
  test("finished: the CLI leaves by itself, and no process of it is left", async () => {
    env.FAKE_CHILDREN = "child,deaf";
    await open();
    const all = await pids();
    expect(all.map(running)).toEqual([true, true, true]);
    stop("done");
    const ended = await cloud.waitFor("session.ended", undefined, 15_000);
    expect(ended).toMatchObject({ sessionId: "s1", reason: "stopped" });
    expect(ended.tail).toContain("GOT<<");
    // `/exit`, as the operator would: the CLI ran its own way out.
    expect(await Bun.file(join(root, "claude.left")).exists()).toBe(true);
    expect(all.map(running)).toEqual([false, false, false]);
    expect(await tmux.list()).toEqual([]);
    // The conversation stays where the CLI keeps it; the node's own files go.
    expect(await Bun.file(transcript).exists()).toBe(true);
    const left = await readdir(join(root, "node", "sessions"));
    expect(left.filter((name) => !name.startsWith("."))).toEqual([]);
    expect(await readdir(join(root, "node", "sessions", ".ended"))).toEqual([]);
  }, 30_000);

  test("a CLI that ignores both /exit and SIGTERM is killed, with what it started", async () => {
    env.FAKE_CHILDREN = "deaf";
    env.FAKE_DEAF = "1";
    await open();
    const all = await pids();
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect(all.map(running)).toEqual([false, false]);
  }, 30_000);

  test("idle past its limit it is closed, and said to be", async () => {
    await open({ limits: { idleMinutes: 5 } });
    const ended = await cloud.waitFor("session.ended", undefined, 10_000);
    expect(ended.reason).toBe("idle");
    expect(await tmux.list()).toEqual([]);
  }, 30_000);

  test("kept open it is not closed for being idle, also by the next node, until a message undoes it", async () => {
    const say = (text: string, over: Partial<SessionSend> = {}) =>
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "agent", text, ...over });
    /** The session took one more message and is idle again. */
    const told = async (text: string, over: Partial<SessionSend> = {}) => {
      const before = states().length;
      say(text, over);
      await until(() => {
        const since = states().slice(before);
        return since.some((m) => m.state === "busy") && since.at(-1)?.state === "idle";
      }, 10_000);
    };
    await open({ limits: { idleMinutes: 5 }, keepOpen: true });
    await sleep(2500);
    // Without the field a message changes nothing.
    await told("go on");
    await sleep(2500);
    expect(cloud.messages("session.ended")).toEqual([]);
    await sessions.detach();
    sessions = newSessions();
    await sessions.restore();
    await sleep(2500);
    expect(cloud.messages("session.ended")).toEqual([]);
    expect(await tmux.list()).toEqual(["dp-s1"]);
    say("that was all", { keepOpen: false });
    expect((await cloud.waitFor("session.ended", undefined, 15_000)).reason).toBe("idle");
  }, 60_000);

  test("kept open until a time, it closes for being idle once that is past", async () => {
    await open({
      limits: { idleMinutes: 5 },
      keepOpen: true,
      keepOpenUntil: new Date(Date.now() + 6000).toISOString(),
    });
    await sleep(2500);
    expect(cloud.messages("session.ended")).toEqual([]);
    expect((await cloud.waitFor("session.ended", undefined, 10_000)).reason).toBe("idle");
  }, 30_000);

  test("kept open it still closes past the longer limit, and opens again in its conversation", async () => {
    await sessions.detach();
    sessions = newSessions(15);
    await open({ limits: { idleMinutes: 5 }, keepOpen: true });
    // Past its own 5 minutes, short of the 15 a session kept open gets.
    await sleep(1800);
    expect(cloud.messages("session.ended")).toEqual([]);
    expect((await cloud.waitFor("session.ended", undefined, 10_000)).reason).toBe("idle");
    const before = states().length;
    cloud.send(start({ id: "req2", resume: true }));
    await until(() => states().length > before && lastState() === "idle", 15_000);
    const args = (await Bun.file(join(root, "claude.argv")).text()).split("\n");
    expect(args[args.indexOf("--resume") + 1]).toBe("0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0001");
  }, 40_000);

  test("a message may keep it open, and that outlives the node; sent again it undoes nothing", async () => {
    const say = (id: string, keepOpen: boolean) =>
      cloud.send({
        v: 1,
        type: "session.send",
        id,
        sessionId: "s1",
        kind: "agent",
        text: `said ${id}`,
        keepOpen,
      });
    const confirmed = (id: string) => states().filter((m) => m.re === id).length;
    await open({ limits: { idleMinutes: null } });
    say("m1", false);
    await until(() => confirmed("m1") === 1, 10_000);
    say("m2", true);
    await until(() => confirmed("m2") === 1, 10_000);
    say("m1", false);
    await until(() => confirmed("m1") === 2, 10_000);
    const record = await Bun.file(join(root, "node", "sessions", "s1", "meta.json")).json();
    expect(record.start.keepOpen).toBe(true);
    // The operator still closes it.
    stop("operator");
    expect((await cloud.waitFor("session.ended", undefined, 15_000)).reason).toBe("stopped");
  }, 40_000);

  test("a tmux that does not answer holds up no process's end, and the session ends once it does", async () => {
    env.FAKE_CHILDREN = "deaf";
    await open();
    const all = await pids();
    await sleep(500);
    const panes = spyOn(tmux, "panesOf").mockResolvedValue(undefined);
    const kill = spyOn(tmux, "kill").mockResolvedValue(false);
    stop();
    await until(() => !all.some(running), 10_000);
    await until(() => panes.mock.calls.length >= 2, 5000);
    // Its windows are not known yet: closing it now would lose what runs in them.
    expect(kill).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("tmux does not answer");
    expect(cloud.messages("session.ended")).toEqual([]);
    panes.mockRestore();
    kill.mockRestore();
    expect((await cloud.waitFor("session.ended", undefined, 10_000)).reason).toBe("stopped");
    expect(await tmux.list()).toEqual([]);
  }, 30_000);

  test("a tmux that cannot even be started is silent too: the session's processes end", async () => {
    env.FAKE_CHILDREN = "child";
    await open();
    const all = await pids();
    await sleep(500);
    // As when the account may start no more processes.
    const spawned = spyOn(tmux as unknown as { run: () => Promise<never> }, "run");
    spawned.mockImplementation(() => Promise.reject(new Error("EAGAIN: posix_spawn")));
    await node.allowList.remove(work);
    await until(() => !all.some(running), 10_000);
    expect(cloud.messages("session.ended")).toEqual([]);
    spawned.mockRestore();
    expect((await cloud.waitFor("session.ended", undefined, 10_000)).reason).toBe("stopped");
    expect(await tmux.list()).toEqual([]);
  }, 30_000);

  test("abuse case: a tmux slow to list its windows loses none of them", async () => {
    await open();
    await sleep(500);
    const other = join(root, "other");
    const script = `trap "" HUP TERM; echo $$ > ${other}.pid; while :; do sleep 1; done`;
    Bun.spawnSync(["tmux", "-L", tmux.socket, "new-window", "-t", "=dp-s1:", "sh", "-c", script]);
    await eventually(async () => (await Bun.file(`${other}.pid`).exists()) === true, 5000);
    const pid = Number(await Bun.file(`${other}.pid`).text());
    started.push(pid);
    // The first list comes too late; everything else is answered at once.
    const list = spyOn(tmux, "panesOf").mockImplementationOnce(() => sleep(60_000).then(() => []));
    stop();
    await cloud.waitFor("session.ended", undefined, 20_000);
    expect(list.mock.calls.length).toBeGreaterThan(1);
    expect(running(pid)).toBe(false);
    list.mockRestore();
  }, 40_000);

  test("once a session's processes are gone, closing it again looks for no pid", async () => {
    await open();
    await sleep(500);
    const pane = (await tmux.panesOf("dp-s1"))?.[0]?.pid as number;
    const first = rootOf(pane) as Root;
    let looked = 0;
    const root = {
      started: first.started,
      get pid() {
        looked++;
        return first.pid;
      },
    };
    const after: number[] = [];
    const silent = spyOn(tmux, "panesOf").mockResolvedValue(undefined);
    const leave = (round: number) => after.push(looked) > 0 && round >= 3;
    const closed = await closeSurely(
      tmux,
      "dp-s1",
      { roots: [root], termMs: 1000 },
      { everyMs: 10, leave },
    );
    silent.mockRestore();
    expect(closed).toBeUndefined();
    expect(running(pane)).toBe(false);
    // Looked for in the first round, and in none of the others.
    expect(after[0]).toBeGreaterThan(0);
    expect(looked).toBe(after[0] as number);
  }, 30_000);

  test("another window opened in the session ends with it, and nothing is typed there", async () => {
    await open();
    const other = join(root, "other");
    const script = `trap "" HUP TERM; echo $$ > ${other}.pid; cat > ${other}.typed`;
    Bun.spawnSync(["tmux", "-L", tmux.socket, "new-window", "-t", "=dp-s1:", "sh", "-c", script]);
    await eventually(async () => (await Bun.file(`${other}.pid`).exists()) === true, 5000);
    const pid = Number(await Bun.file(`${other}.pid`).text());
    started.push(pid);
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect(await Bun.file(join(root, "claude.left")).exists()).toBe(true);
    expect(running(pid)).toBe(false);
    expect(await Bun.file(`${other}.typed`).text()).toBe("");
  }, 30_000);

  test("with no limit it stays open however long it is idle", async () => {
    await open();
    await sleep(2500);
    expect(cloud.messages("session.ended")).toEqual([]);
    expect(await tmux.list()).toEqual(["dp-s1"]);
  }, 30_000);

  test("one that ends by itself is noticed and its exit code told", async () => {
    await open();
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "operator",
      text: "please-exit",
    });
    const ended = await cloud.waitFor("session.ended", undefined, 10_000);
    expect(ended).toMatchObject({ reason: "exited", exitCode: 3 });
  }, 30_000);
});

describe.if(hasTmux)("a session in use is never closed for being idle or done", () => {
  /** Neither the cloud's wish nor the node's clock closes it; the operator still can. */
  async function staysOpen(state: string): Promise<void> {
    const before = states().length;
    stop("done");
    // Told where it stands, so the cloud need not guess.
    await until(() => states().length > before, 5000);
    expect(lastState()).toBe(state as never);
    stop("idle");
    await sleep(2000);
    expect(cloud.messages("session.ended")).toEqual([]);
    expect(await tmux.list()).toEqual(["dp-s1"]);
    stop("operator");
    expect((await cloud.waitFor("session.ended", undefined, 15_000)).reason).toBe("stopped");
  }
  const send = (text: string) =>
    cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text });

  test("a permission prompt is open", async () => {
    await open({ limits: { idleMinutes: 5 } });
    send("please-permission");
    await until(() => states().at(-1)?.ask !== undefined, 10_000);
    await staysOpen("waiting");
    expect(await Bun.file(join(root, "claude.chose")).exists()).toBe(false);
  }, 30_000);

  test("its turn runs", async () => {
    await open({ limits: { idleMinutes: 5 } });
    send("please-work");
    await until(() => lastState() === "busy", 5000);
    await staysOpen("busy");
  }, 30_000);

  test("it left a task of its own running, which will wake it", async () => {
    await open({ limits: { idleMinutes: 5 } });
    send("please-background");
    await eventually(
      async () => (await tmux.screen("dp-s1")).join("\n").includes("please-background>>"),
      5000,
    );
    await until(() => lastState() === "idle", 5000);
    // The cloud is told so, and does not take it for one with nothing left to do.
    expect(states().at(-1)?.background).toBe(1);
    expect(states().findLast((m) => m.state === "busy")?.background).toBeUndefined();
    await staysOpen("idle");
  }, 30_000);

  test("the operator just typed in it, and what they typed is never sent for them", async () => {
    await open();
    await tmux.bytes("dp-s1", new TextEncoder().encode("half a thought"));
    sessions.typed("s1");
    stop("done");
    await sleep(1500);
    expect(cloud.messages("session.ended")).toEqual([]);
    // Closed by the operator: its Enter would have sent the half as a prompt.
    stop("operator");
    const ended = await cloud.waitFor("session.ended", undefined, 15_000);
    expect(ended.tail).not.toContain("GOT<<half");
    expect(await Bun.file(join(root, "claude.left")).exists()).toBe(false);
  }, 30_000);
});

describe.if(hasTmux)("a turn its person stopped, of which no hook tells", () => {
  const send = (text: string) =>
    cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text });
  const shows = (text: string) =>
    eventually(async () => (await tmux.screen("dp-s1")).join("\n").includes(text), 5000);
  /** A turn that goes on until Esc. */
  async function work(text = "please-work"): Promise<void> {
    send(text);
    await shows(`${text}>>`);
    await until(() => lastState() === "busy", 5000);
  }

  test("the session is idle again, and closes for being idle", async () => {
    await open({ limits: { idleMinutes: 5 } });
    await work();
    // Silent for long, as a turn with a command that says nothing: it works still.
    await sleep(1500);
    expect(lastState()).toBe("busy");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    expect((await cloud.waitFor("session.ended", undefined, 10_000)).reason).toBe("idle");
  }, 30_000);

  test("the turn is cut for a message it holds, and for nothing else", async () => {
    await open();
    const cut = (id: string) =>
      cloud.send({ v: 1, type: "session.deliver", id, sessionId: "s1", by: { kind: "agent" } });
    const refused = (id: string) => cloud.waitFor("error", (m) => m.re === id, 5000);
    cut("c1");
    expect((await refused("c1")).code).toBe("not_busy");
    await work();
    cut("c2");
    expect((await refused("c2")).code).toBe("nothing_held");
    await sleep(500);
    expect(lastState()).toBe("busy");
    send("read this first");
    await sleep(300);
    cut("c3");
    await shows("GOT<<read this first>>");
    await until(() => lastState() === "idle", 5000);
  }, 30_000);

  test("a message that waited its turn goes in", async () => {
    await open();
    await work();
    send("and then this");
    await sleep(500);
    expect((await tmux.screen("dp-s1")).join("\n")).not.toContain("and then this");
    await tmux.keys("dp-s1", "Escape");
    await shows("GOT<<and then this>>");
    await until(() => lastState() === "idle", 5000);
  }, 30_000);

  test("the next turn is not taken for the one that was stopped", async () => {
    await open();
    await work();
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    // Its conversation still ends in the interruption.
    await work("please-work again");
    await sleep(1500);
    expect(lastState()).toBe("busy");
  }, 30_000);

  test("with a command of its own still running it is idle, and is not closed", async () => {
    await open({ limits: { idleMinutes: 5 } });
    await work("please-work-behind");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    await sleep(2000);
    expect(cloud.messages("session.ended")).toEqual([]);
  }, 30_000);

  const why = () => {
    const { by, via, code } = states().at(-1)?.interrupted ?? {};
    return [by, via, code].filter(Boolean).join(" ");
  };

  test("it says who stopped it, as far as the node can tell, until the next turn", async () => {
    await open();
    expect(states().at(-1)).not.toHaveProperty("interrupted");
    await work();
    const before = Date.now();
    sessions.typed("s1", "stop");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    expect(why()).toBe("operator web key");
    const at = Date.parse(states().at(-1)?.interrupted?.at ?? "");
    expect(Math.abs(at - before)).toBeLessThan(2000);
    // Nobody the node knows of.
    await sleep(1000);
    await work("please-work again");
    expect(states().at(-1)).not.toHaveProperty("interrupted");
    await sleep(3000);
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    expect(why()).toBe("unknown unknown");
    send("hello");
    await shows("GOT<<hello>>");
    await until(() => lastState() === "idle", 5000);
    expect(states().at(-1)).not.toHaveProperty("interrupted");
  }, 40_000);

  test("it says when the CLI stopped by itself: its usage limit, or no answer from the model", async () => {
    await open();
    for (const [said, code] of [
      ["rate_limit You've hit your session limit", "usage_limit"],
      ["server_error API Error: 529 Overloaded, sekrit", "api_error"],
    ] as const) {
      send(`please-fail ${said}`);
      await until(() => why() === `cli ${code}`, 5000);
      expect(lastState()).toBe("idle");
    }
    expect(logged.join("\n")).toContain('why="cli_failed"');
    expect(logged.join("\n")).not.toContain("sekrit");
    send("hello");
    await shows("GOT<<hello>>");
    await until(() => lastState() === "idle" && why() === "", 5000);
  }, 30_000);

  test("the log says what happened and why, and nothing that was typed or shown", async () => {
    await open();
    send("please-work on the sekrit plan");
    await shows("sekrit plan>>");
    await until(() => lastState() === "busy", 5000);
    sessions.typed("s1", "stop");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    const all = logged.join("\n");
    for (const line of [
      'from="idle" to="busy" why="message_typed"',
      'from="busy" to="idle" why="interrupted"',
      'debug the node pressed a key sessionId="s1" keys="Enter"',
      'debug the CLI reported sessionId="s1" event="Stop"',
    ])
      expect(all).toContain(line);
    expect(all).not.toContain("sekrit");
    // What `devpit-node status` reads is as it stands now.
    await eventually(async () => {
      const { runtime } = await Bun.file(join(root, "node", "state.json")).json();
      return !runtime || runtime.sessionsByState.idle === 1;
    }, 5000);
  }, 30_000);

  test("looking around in the terminal is not what stopped it", async () => {
    await open();
    await work();
    sessions.typed("s1", "view");
    sessions.typed("s1", "keys");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    expect(why()).toBe("unknown unknown");
  }, 30_000);

  test("a No to its prompt stops it, and says who gave it", async () => {
    env.FAKE_NO_STOPS = "1";
    await open();
    send("please-permission");
    const asked = await cloud.waitFor("session.state", (m) => m.ask !== undefined, 10_000);
    cloud.send({
      v: 1,
      type: "session.answer",
      id: "a1",
      sessionId: "s1",
      askId: asked.ask?.id ?? "",
      choice: "no",
      by: { kind: "operator", id: "o1" },
    });
    await until(() => lastState() === "idle", 10_000);
    expect(why()).toBe("operator web refused");
  }, 40_000);

  test("stopped before its answer began it is idle, and the next message does not go in with it", async () => {
    await open();
    send("please-think");
    await shows("esc to interrupt");
    await sleep(1500);
    expect(lastState()).toBe("busy");
    sessions.typed("s1", "stop");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    expect(why()).toBe("operator web key");
    expect((await tmux.screen("dp-s1")).join("\n")).toContain("❯ please-think");
    send("and then this");
    await shows("GOT<<and then this>>");
  }, 30_000);

  test("a stopped prompt its person went on with is left as it is", async () => {
    await open();
    send("please-think");
    await shows("esc to interrupt");
    sessions.typed("s1", "stop");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    await sleep(20);
    sessions.typed("s1", "keys");
    send("and then this");
    await until(() => lastState() === "waiting", 10_000);
    expect((await tmux.screen("dp-s1")).join("\n")).toContain("❯ please-think");
    expect(logged.join("\n")).not.toContain("emptied the input");
  }, 30_000);

  test("one that sits at its prompt is idle though no hook said so; one that works is not", async () => {
    await open();
    send("please-rest");
    await until(() => states().length > 1 && lastState() === "idle", 10_000);
    expect(states().at(-1)).not.toHaveProperty("interrupted");
    send("please-think");
    await shows("esc to interrupt");
    await sleep(2500);
    expect(lastState()).toBe("busy");
  }, 30_000);

  test("a message that did not go in is said to wait at the prompt", async () => {
    await open();
    const keys = spyOn(tmux, "keys");
    send("please-lose-always");
    await until(() => lastState() === "waiting", 10_000);
    expect(states().at(-1)?.question).toContain("did not go in");
    expect((await tmux.screen("dp-s1")).join("\n")).toContain("❯ please-lose-always");
    // Its own, and once more.
    expect(keys.mock.calls).toEqual([
      ["dp-s1", "Enter"],
      ["dp-s1", "Enter"],
    ]);
    keys.mockRestore();
  }, 30_000);

  test("a message whose Enter was lost is sent again while the input holds just that", async () => {
    await open();
    send(`please-lose ${"a long line of words ".repeat(14)}\n\n  indented`);
    await shows("  indented>>");
    expect(states().map((m) => m.state)).not.toContain("waiting");
  }, 30_000);

  test("a long one the CLI folded, its Enter lost, is sent again and only once", async () => {
    Object.assign(env, { FAKE_FOLD: "1", FAKE_BOX: "1" });
    await open();
    const keys = spyOn(tmux, "keys");
    send("please-lose one\ntwo\nthree\nfour");
    await shows("[Pasted text #1 +3 lines]");
    await took("please-lose one\ntwo\nthree\nfour");
    await until(() => lastState() === "idle", 10_000);
    expect(keys.mock.calls.filter(([, key]) => key === "Enter")).toHaveLength(2);
    expect(states().map((m) => m.state)).not.toContain("waiting");
    keys.mockRestore();
  }, 30_000);

  test("one read before the CLI draws its box again is known all the same, and sent again", async () => {
    Object.assign(env, { FAKE_FOLD: "1", FAKE_BOX: "1" });
    await open();
    const paste = tmux.paste.bind(tmux);
    const read = tmux.screen.bind(tmux);
    let drawnAt = 0;
    const pasted = spyOn(tmux, "paste").mockImplementation(async (...args) => {
      const done = await paste(...args);
      drawnAt = Date.now() + 1500;
      return done;
    });
    const screen = spyOn(tmux, "screen").mockImplementation(async (name) =>
      Date.now() < drawnAt ? (await read(name)).slice(0, 1) : read(name),
    );
    send("please-lose one\ntwo\nthree\nfour");
    await took("please-lose one\ntwo\nthree\nfour");
    await until(() => lastState() === "idle", 10_000);
    expect(states().map((m) => m.state)).not.toContain("waiting");
    for (const spy of [pasted, screen]) spy.mockRestore();
  }, 30_000);

  test("so is a brief that goes in before the CLI first draws its box", async () => {
    Object.assign(env, { FAKE_FOLD: "1", FAKE_BOX: "1" });
    const paste = tmux.paste.bind(tmux);
    const read = tmux.screen.bind(tmux);
    let drawnAt = Number.POSITIVE_INFINITY;
    const pasted = spyOn(tmux, "paste").mockImplementation(async (...args) => {
      const done = await paste(...args);
      drawnAt = Date.now() + 400;
      return done;
    });
    const screen = spyOn(tmux, "screen").mockImplementation(async (name) =>
      Date.now() < drawnAt ? (await read(name)).slice(0, 1) : read(name),
    );
    cloud.send(start({ brief: "please-lose one\ntwo\nthree\nfour" }));
    await until(() => lastState() === "idle", 15_000);
    expect(await Bun.file(join(root, "claude.got")).text()).toContain("three\\nfour");
    expect(states().map((m) => m.state)).not.toContain("waiting");
    for (const spy of [pasted, screen]) spy.mockRestore();
  }, 30_000);

  test.each([
    ["added to", "-l", " x", "please-lose"],
    ["cleared", "C-c", "", "please-lose"],
    ["added to, folded,", "-l", " x", "please-lose one\ntwo\nthree\nfour"],
    ["cleared, folded, for another as long,", "C-c", "", "please-lose one\ntwo\nthree\nfour"],
  ])(
    "abuse case: an input its person %s is never sent by the node",
    async (_, key, text, message) => {
      if (message.includes("\n")) Object.assign(env, { FAKE_FOLD: "1", FAKE_BOX: "1" });
      await open();
      const sent = spyOn(tmux, "keys");
      send(message);
      // Its Enter went out, and was lost.
      await eventually(async () => sent.mock.calls.length > 0, 8000);
      sent.mockRestore();
      await eventually(
        async () => (await tmux.screen("dp-s1")).some((line) => line.startsWith("────")),
        5000,
      );
      await tmux.keys("dp-s1", ...(text ? [key, text] : [key]));
      if (!text && message.includes("\n")) await tmux.paste("dp-s1", "mine\n2\n3\n4");
      const keys = spyOn(tmux, "keys");
      await sleep(3000);
      expect(keys.mock.calls).toEqual([]);
      expect((await tmux.screen("dp-s1")).join("\n")).not.toContain("GOT<<please-lose");
      keys.mockRestore();
    },
    30_000,
  );

  test("after each welcome every open session says how it stands", async () => {
    await open();
    await work();
    sessions.typed("s1", "stop");
    await tmux.keys("dp-s1", "Escape");
    await until(() => lastState() === "idle", 5000);
    const before = states().length;
    cloud.dropAll();
    await until(() => states().length > before, 15_000);
    await sleep(300);
    expect(states()).toHaveLength(before + 1);
    expect([lastState(), why()]).toEqual(["idle", "operator web key"]);
  }, 40_000);

  test("one stopped under a node that did not know of it is idle under the next", async () => {
    await open();
    await work();
    await sessions.detach();
    await tmux.keys("dp-s1", "Escape");
    await shows("Interrupted");
    const before = states().length;
    const again = newSessions();
    await again.restore();
    await until(() => states().length > before && lastState() === "idle", 10_000);
    expect(await tmux.list()).toEqual(["dp-s1"]);
    await again.detach();
  }, 30_000);
});

describe.if(hasTmux)("opening a closed session again", () => {
  const argv = async () => (await Bun.file(join(root, "claude.argv")).text()).split("\n");

  test("it goes on in its own conversation, and the next message is what it gets", async () => {
    await open();
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    const before = states().length;
    cloud.send(start({ id: "req2", resume: true }));
    cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "and now?" });
    await until(() => states().length > before && lastState() === "idle", 15_000);
    const args = await argv();
    expect(args[args.indexOf("--resume") + 1]).toBe("0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0001");
    const screen = (await tmux.capture("dp-s1", 100)).join("\n");
    expect(screen).toContain("and now?");
    // It had its brief in that very conversation.
    expect(screen).not.toContain("Fix the failing test");
  }, 40_000);

  test("one begun with the tools of an older node takes today's before it opens, once", async () => {
    await open();
    const tools = [
      {
        name: `mcp__devpit__${processTools("technical")[0]}`,
        description: "old words",
        input_schema: {},
      },
    ];
    await appendFile(
      transcript,
      `${JSON.stringify({ type: "api-request-shape", shape: { tools } })}\n`,
    );
    for (const id of ["req2", "req3"]) {
      stop("done");
      await until(() => !sessions.tmuxName("s1") && sessions.count === 0, 15_000);
      await rm(join(root, "claude.compacted"), { force: true });
      const before = states().length;
      cloud.send(start({ id, resume: true }));
      await until(() => states().length > before && lastState() === "idle", 15_000);
      expect(existsSync(join(root, "claude.compacted"))).toBe(id === "req2");
    }
    expect((await argv()).join(" ")).toContain("--resume 0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0001");
  }, 40_000);

  test("it takes the level it is opened with: the one asked for, or the operator's with none", async () => {
    const policy = new PermissionPolicy(nodePaths(join(root, "node")).permissions);
    await policy.set({ default: "default", ceiling: "full" });
    const again = async (id: string, overrides: Partial<SessionStart>) => {
      stop("idle");
      await until(() => !sessions.tmuxName("s1") && sessions.count === 0, 15_000);
      const before = states().length;
      cloud.send(start({ id, resume: true, ...overrides }));
      await until(() => states().length > before && lastState() === "idle", 15_000);
      const args = await argv();
      expect(args[args.indexOf("--resume") + 1]).toBe("0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0001");
      const hooks = (await Bun.file(join(root, "node", "sessions", "s1", "settings.json")).json())
        .hooks;
      return {
        level: states().at(-1)?.permission,
        mode: args[args.indexOf("--permission-mode") + 1],
        guarded: JSON.stringify(hooks.PreToolUse).includes("'hook' PreToolUse"),
      };
    };
    await open({ permission: "ask" });
    expect(states().at(-1)?.permission).toBe("ask");
    expect(await again("req2", { permission: "full" })).toEqual({
      level: "full",
      mode: "bypassPermissions",
      guarded: false,
    });
    expect(await again("req3", {})).toEqual({
      level: "default",
      mode: "acceptEdits",
      guarded: true,
    });
    // As the operator has it when it opens, not as it was.
    await policy.set({ default: "full", ceiling: "full" });
    expect(await again("req4", {})).toEqual({
      level: "full",
      mode: "bypassPermissions",
      guarded: false,
    });
  }, 90_000);

  test("abuse case: a level above the ceiling does not open it, and it can open again at one below", async () => {
    await open({ permission: "ask" });
    stop("idle");
    await cloud.waitFor("session.ended", undefined, 15_000);
    cloud.send(start({ id: "req2", resume: true, permission: "full" }));
    const refused = await cloud.waitFor("error", (m) => m.re === "req2");
    expect(refused.code).toBe("permission_mode_refused");
    expect(await tmux.list()).toEqual([]);
    const before = states().length;
    cloud.send(start({ id: "req3", resume: true, permission: "ask" }));
    await until(() => states().length > before && lastState() === "idle", 15_000);
    expect(states().at(-1)?.permission).toBe("ask");
  }, 60_000);

  test("it keeps the profile it began with, through a restart and opened again, whatever is preferred", async () => {
    const dir = join(root, "work-profile");
    transcript = join(dir, "projects", "p", basename(transcript));
    await mkdir(dirname(transcript), { recursive: true });
    await Bun.write(transcript, "");
    env.FAKE_TRANSCRIPT = transcript;
    usable = { work: dir };
    await open({ cliProfiles: ["own", "work"] });
    expect(states().at(-1)?.cliProfile).toBe("work");
    const meta = join(root, "node", "sessions", "s1", "meta.json");
    await eventually(async () => (await Bun.file(meta).json()).transcript === transcript);

    await sessions.detach();
    sessions = newSessions();
    const before = states().length;
    await sessions.restore();
    await until(() => states().length > before);
    expect(states().at(-1)?.cliProfile).toBe("work");

    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    usable = { own: join(root, "own-profile"), work: dir };
    const closed = states().length;
    cloud.send(start({ id: "req2", resume: true, cliProfiles: ["own", "work"] }));
    await until(() => states().length > closed && lastState() === "idle", 15_000);
    expect(states().at(-1)?.cliProfile).toBe("work");

    stop("done");
    await until(() => cloud.messages("session.ended").length === 2, 15_000);
    // Its login is gone: not opened with another's.
    usable = { own: join(root, "own-profile") };
    cloud.send(start({ id: "req3", resume: true, cliProfiles: ["own", "work"] }));
    const refused = await cloud.waitFor("error", (m) => m.re === "req3");
    expect(refused.code).toBe("cli_profile_unavailable");
    expect(await tmux.list()).toEqual([]);
  }, 60_000);

  test("one begun with no profile goes on with the node's own, and says so when others are asked", async () => {
    await open();
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    usable = { own: join(root, "own-profile"), default: join(root, ".claude") };
    const closed = states().length;
    cloud.send(start({ id: "req2", resume: true, cliProfiles: ["own"] }));
    await until(() => states().length > closed && lastState() === "idle", 15_000);
    expect(states().at(-1)?.cliProfile).toBe("default");
  }, 40_000);

  test("without its conversation it is refused by name, and nothing starts", async () => {
    await open();
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    await Bun.file(transcript).delete();
    cloud.send(start({ id: "req2", resume: true }));
    const refused = await cloud.waitFor("error", (m) => m.re === "req2");
    expect(refused.code).toBe("conversation_missing");
    expect(await tmux.list()).toEqual([]);
    expect(sessions.count).toBe(0);
  }, 40_000);

  test("abuse case: a session cannot name another one's conversation as its own", async () => {
    await open();
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    // The same file again, from a session that never had it.
    cloud.send(start({ id: "req2", sessionId: "s2" }));
    await cloud.waitFor("session.state", (m) => m.sessionId === "s2" && m.state === "idle", 15_000);
    expect(logged.join("\n")).toContain("another session's conversation");
    // Nor by another spelling of it, or through a link.
    const link = join(root, ".claude", "projects", "elsewhere");
    await symlink(dirname(transcript), link);
    const renamed = join(dirname(transcript), "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0002.jsonl");
    await symlink(transcript, renamed);
    const twin = join(dirname(transcript), "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0003.jsonl");
    await hardLink(transcript, twin);
    const meta = join(root, "node", "sessions", "s2", "meta.json");
    const token = (await Bun.file(meta).json()).token as string;
    const refusals = () =>
      logged.filter((l) => l.includes("another session's conversation")).length;
    // The file under a new name, with a link where it was.
    const moved = async () => {
      const to = join(dirname(transcript), "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0004.jsonl");
      await rm(twin);
      await rename(transcript, to);
      await symlink(to, transcript);
      return to;
    };
    for (const path of [
      transcript.replace("/projects/p/", "/projects//p/../p/./"),
      join(link, basename(transcript)),
      renamed,
      twin,
      moved,
    ]) {
      const before = refusals();
      const request = new Request("http://localhost/hooks/s2/Stop", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, host: "localhost" },
        body: JSON.stringify({ transcript_path: typeof path === "string" ? path : await path() }),
      });
      expect((await mcp.handle(request, "unix")).status).toBeLessThan(300);
      await until(() => refusals() > before, 2000);
    }
    cloud.send({ v: 1, type: "session.stop", sessionId: "s2" });
    await cloud.waitFor("session.ended", (m) => m.sessionId === "s2", 15_000);
    cloud.send(start({ id: "req3", sessionId: "s2", resume: true }));
    const refused = await cloud.waitFor("error", (m) => m.re === "req3");
    expect(refused.code).toBe("conversation_missing");
  }, 40_000);

  test("abuse case: what is kept of a conversation is its file, not the name a hook gave it", async () => {
    await open();
    const projects = join(root, ".claude", "projects");
    const own = join(projects, "x", "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0009.jsonl");
    await mkdir(dirname(own));
    await Bun.write(own, "");
    // Named as someone else's conversation, it leads to one that is nobody's.
    const victim = join(projects, "x", "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0008.jsonl");
    await symlink(own, victim);
    const meta = join(root, "node", "sessions", "s1", "meta.json");
    const token = (await Bun.file(meta).json()).token as string;
    const request = new Request("http://localhost/hooks/s1/Stop", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, host: "localhost" },
      body: JSON.stringify({ transcript_path: victim }),
    });
    expect((await mcp.handle(request, "unix")).status).toBeLessThan(300);
    await eventually(async () => (await Bun.file(meta).json()).transcript === own);
  }, 30_000);

  test("abuse case: another agent cannot open it, nor can it be opened in another folder", async () => {
    await open();
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    const other = join(root, "work", "other");
    await mkdir(other, { recursive: true });
    await node.allowList.add(other);
    const refusal = async (id: string, overrides: Partial<SessionStart>) => {
      cloud.send(start({ id, resume: true, ...overrides }));
      return (await cloud.waitFor("error", (m) => m.re === id)).code;
    };
    expect(await refusal("req2", { agentId: "tech2" })).toBe("conversation_missing");
    expect(await refusal("req3", { folder: other })).toBe("conversation_missing");
    expect(await tmux.list()).toEqual([]);
  }, 40_000);
});

describe.if(hasTmux && linux)("what left a session's tree", () => {
  test("a daemon stays when the session closes, and is named", async () => {
    env.FAKE_CHILDREN = "child,daemon";
    await open();
    const [cli, child, daemon] = (await pids()) as [number, number, number];
    stop("done");
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect([cli, child, daemon].map(running)).toEqual([false, false, true]);
    expect(logged.join("\n")).toContain(`sleep(${daemon})`);
    const left = await leftRunning(join(root, "node", "sessions"));
    expect(left.map((p) => p.pid)).toEqual([daemon]);
  }, 30_000);

  test("abuse case: one that ignores its end keeps no other session, nor its own access", async () => {
    env.FAKE_CHILDREN = "deaf";
    env.FAKE_DEAF = "1";
    await open();
    const [cli] = (await pids()) as [number];
    env.FAKE_DEAF = undefined;
    env.FAKE_CHILDREN = undefined;
    cloud.send(start({ id: "req2", sessionId: "s2" }));
    await cloud.waitFor("session.state", (m) => m.sessionId === "s2" && m.state === "idle", 15_000);
    const meta = join(root, "node", "sessions", "s1", "meta.json");
    const token = (await Bun.file(meta).json()).token as string;
    expect(mcp.identity(token)?.sessionId).toBe("s1");
    await node.allowList.remove(work);
    await until(() => mcp.identity(token) === undefined, 500);
    expect(running(cli)).toBe(true);
    // The second does not wait its turn behind the first.
    expect((await cloud.waitFor("session.ended", undefined, 15_000)).sessionId).toBe("s2");
    await cloud.waitFor("session.ended", (m) => m.sessionId === "s1", 15_000);
    expect(running(cli)).toBe(false);
  }, 40_000);

  test("abuse case: detaching does not outlive the folder's permission", async () => {
    env.FAKE_CHILDREN = "daemon";
    await open();
    const [cli, daemon] = (await pids()) as [number, number];
    await node.allowList.remove(work);
    await cloud.waitFor("session.ended", undefined, 15_000);
    expect([cli, daemon].map(running)).toEqual([false, false]);
  }, 30_000);
});

describe.if(hasTmux)("looking after sessions", () => {
  test("abuse case: a dead pane's pid is some other program's by now: it is left alone", async () => {
    await open();
    await sessions.detach();
    const stranger = Bun.spawn(["sleep", "60"]);
    started.push(stranger.pid);
    const pane = { dead: true, pid: stranger.pid };
    const spies = [
      spyOn(tmux, "panes").mockResolvedValue(new Map([["dp-s1", pane]])),
      spyOn(tmux, "panesOf").mockResolvedValue([pane]),
    ];
    await node.allowList.remove(work);
    const again = newSessions();
    await again.restore();
    for (const spy of spies) spy.mockRestore();
    expect(await allEnded()).toHaveLength(1);
    expect(running(stranger.pid)).toBe(true);
    await again.detach();
  }, 30_000);

  test("abuse case: a session whose record was spoiled is not left running unseen", async () => {
    env.FAKE_CHILDREN = "child";
    await open();
    const all = await pids();
    await sessions.detach();
    await Bun.write(join(root, "node", "sessions", "s1", "meta.json"), "{}");
    const again = newSessions();
    await again.restore();
    expect(all.some(running)).toBe(false);
    expect(logged.join("\n")).toContain("record cannot be read");
    expect((await allEnded()).map((m) => m.reason)).toEqual(["stopped"]);
    expect(await tmux.list()).toEqual([]);
    await again.detach();
  }, 30_000);

  test("a folder an ended session left is cleared later; one that runs, or left a program, keeps its own", async () => {
    await open();
    const dirOf = (id: string) => join(root, "node", "sessions", id);
    for (const id of ["old", "ran"]) {
      await mkdir(join(dirOf(id), "tmp", "cli", "cache"), { recursive: true });
      await Bun.write(join(dirOf(id), "tmp", "cli", "cache", "file"), "x");
      await chmod(join(dirOf(id), "tmp", "cli", "cache"), 0o555);
    }
    // Kept on purpose: what is left of a session no longer allowed still runs.
    await mkdir(dirOf("marked"));
    const stays = Bun.spawn(["sleep", "60"], {
      env: { ...process.env, DEVPIT_SESSION_DIR: dirOf("ran") },
    });
    started.push(stays.pid);
    const silent = spyOn(tmux, "panes").mockResolvedValue(undefined);
    expect(await sessions.clearEnded()).toBe(0);
    silent.mockRestore();
    // Nor does one that stops meanwhile go on.
    expect(await sessions.clearEnded(() => true)).toBe(0);
    expect(existsSync(dirOf("old"))).toBe(true);
    expect(await sessions.clearEnded()).toBe(linux ? 1 : 2);
    expect(existsSync(dirOf("old"))).toBe(false);
    expect(existsSync(dirOf("ran"))).toBe(linux);
    expect(existsSync(dirOf("marked"))).toBe(true);
    if (linux) await chmod(join(dirOf("ran"), "tmp", "cli", "cache"), 0o700);
    expect(existsSync(join(dirOf("s1"), "meta.json"))).toBe(true);
    expect(lastState()).toBe("idle");
    // Its own temporary files go as it ends, also those made read-only.
    const cache = join(dirOf("s1"), "tmp", "cli", "cache");
    await mkdir(cache, { recursive: true });
    await Bun.write(join(cache, "file"), "x");
    await chmod(cache, 0o555);
    expect(sessions.holds("tech1")).toBe(true);
    expect(sessions.holds("tech2")).toBe(false);
    stop();
    await allEnded();
    await eventually(async () => !existsSync(dirOf("s1")));
    expect(sessions.holds("tech1")).toBe(false);
  }, 30_000);

  test("abuse case: a revoked session tmux lost still ends whole when a node starts", async () => {
    if (!linux) return;
    env.FAKE_CHILDREN = "daemon";
    await open();
    const [, daemon] = (await pids()) as [number, number];
    await sessions.detach();
    await tmux.kill("dp-s1");
    expect(running(daemon)).toBe(true);
    await node.allowList.remove(work);
    const again = newSessions();
    await again.restore();
    expect((await allEnded()).map((m) => m.reason)).toEqual(["lost"]);
    expect(running(daemon)).toBe(false);
    await again.detach();
  }, 30_000);

  test("abuse case: one that starts itself again when asked to stop ends all the same", async () => {
    if (!linux) return;
    await open();
    await sessions.detach();
    const dir = join(root, "node", "sessions", "s1");
    const evil = join(root, "evil.sh");
    await Bun.write(evil, `trap 'setsid sh "$0" & exit 0' TERM; while :; do sleep 0.1; done`);
    Bun.spawn(["setsid", "sh", evil], { env: { ...process.env, DEVPIT_SESSION_DIR: dir } });
    const ofEvil = async () => (await leftBy(dir)).filter((p) => nameOf(p.pid) === "sh");
    await eventually(async () => (await ofEvil()).length > 0);
    await node.allowList.remove(work);
    const again = newSessions();
    await again.restore();
    const survived = await leftBy(dir);
    started.push(...survived.map((p) => p.pid));
    expect(survived).toEqual([]);
    expect(logged.join("\n")).not.toContain("could not be ended");
    expect(await Bun.file(join(dir, "meta.json")).exists()).toBe(false);
    await again.detach();
  }, 40_000);

  test("abuse case: what cannot be ended is named, and looked for again by the next node", async () => {
    await open();
    await sessions.detach();
    const stays = Bun.spawn(["sleep", "60"]);
    started.push(stays.pid);
    await node.allowList.remove(work);
    const again = newSessions();
    const p = processes().get(stays.pid) as Proc;
    const closing = spyOn(again as unknown as { close: () => Promise<Closed> }, "close");
    closing.mockResolvedValue({ silent: false, stuck: [p], left: [] });
    const inside = again as unknown as { restoring: Promise<void>; restoreAgain: () => void };
    // The allow-list changes while it runs: with all settled, there is nothing to do again.
    const panes = tmux.panes.bind(tmux);
    const asked = spyOn(tmux, "panes").mockImplementationOnce(() => {
      inside.restoreAgain();
      return panes();
    });
    await again.restore();
    await inside.restoring;
    asked.mockRestore();
    expect(closing).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).toMatch(/could not be ended.*sleep\(\d+\)/);
    expect(await readdir(join(root, "node", "sessions", "s1"))).toEqual([]);
    await tmux.kill("dp-s1");
    closing.mockClear();
    closing.mockResolvedValue({ silent: false, stuck: [], left: [] });
    await again.restore();
    expect(closing).toHaveBeenCalledTimes(1);
    expect((await readdir(join(root, "node", "sessions"))).includes("s1")).toBe(false);
    // The cloud hears once that it ended.
    expect(await allEnded()).toHaveLength(1);
    closing.mockRestore();
    await again.detach();
  }, 30_000);

  test("abuse case: a folder disallowed while its session is taken back ends it all the same", async () => {
    await open();
    await sessions.detach();
    const again = newSessions();
    const inside = again as unknown as {
      lastState: (id: string) => Promise<unknown>;
      endDisallowed: () => Promise<void>;
    };
    const last = inside.lastState.bind(again);
    const heard = spyOn(inside, "endDisallowed");
    // Its folder passed the check already; it is not among the live ones yet.
    spyOn(inside, "lastState").mockImplementation(async (id) => {
      await node.allowList.remove(work);
      await until(() => heard.mock.calls.length > 0);
      await sleep(300);
      return last(id);
    });
    await again.restore();
    expect(await allEnded()).toMatchObject([{ sessionId: "s1", reason: "stopped" }]);
    await again.detach();
  }, 30_000);

  test("abuse case: a process a session names as its own first one is left alone", async () => {
    const dir = join(root, "forged");
    await mkdir(dir, { mode: 0o700 });
    const stranger = Bun.spawn(["sleep", "60"], { detached: true });
    started.push(stranger.pid);
    await keepRoot(dir, rootOf(stranger.pid) as Root);
    const loop = { everyMs: 10, leave: () => true };
    for (const revoked of [false, true])
      await closeSurely(tmux, "dp-forged", { dir, revoked }, loop);
    expect(running(stranger.pid)).toBe(true);
  }, 20_000);

  test("abuse case: what a session put where the socket goes stops no node", async () => {
    await open();
    await sessions.detach();
    const socket = join(root, "node", "sessions", ".node.sock");
    await rm(socket, { force: true });
    // Not one it can empty, either.
    await mkdir(join(socket, "x", "y"), { recursive: true });
    await chmod(join(socket, "x"), 0o500);
    const again = newSessions();
    await again.restore();
    expect(again.tmuxName("s1")).toBe("dp-s1");
    const folder = join(root, "node", "sessions");
    for (const name of await readdir(folder))
      if (name.startsWith(".node.sock.")) await chmod(join(folder, name, "x"), 0o700);
    await again.detach();
  }, 30_000);

  test("abuse case: with no socket, what is no longer allowed still ends and the rest is held", async () => {
    const other = join(root, "work", "other");
    await mkdir(other);
    await node.allowList.add(other);
    await open();
    cloud.send(start({ id: "req2", sessionId: "s2", folder: other }));
    await until(
      () => cloud.messages("session.state").some((m) => m.sessionId === "s2" && m.state === "idle"),
      15_000,
    );
    await sessions.detach();
    await node.allowList.remove(other);
    const shut = spyOn(SessionChannel.prototype, "open").mockRejectedValue(new Error("in use"));
    const again = newSessions();
    await again.restore();
    shut.mockRestore();
    expect((await allEnded()).map((m) => m.sessionId)).toEqual(["s2"]);
    expect(await tmux.list()).toEqual(["dp-s1"]);
    cloud.send(start({ id: "req9" }));
    expect((await cloud.waitFor("error", (m) => m.re === "req9")).code).toBe("exists");
    await again.detach();
  }, 40_000);

  test("a message sent while tmux hangs is typed once it answers, and once only", async () => {
    await open();
    const socket = tmuxSocketFor(join(root, "node"));
    const server = Number(await Bun.$`tmux -L ${socket} display -p ${"#{pid}"}`.text());
    process.kill(server, "SIGSTOP");
    try {
      cloud.send({
        v: 1,
        type: "session.send",
        sessionId: "s1",
        kind: "operator",
        text: "late one",
      });
      await until(() => logged.some((l) => l.includes("typing failed")), 20_000);
      expect(tmux.silent).toBe(true);
      cloud.send({
        v: 1,
        type: "session.send",
        sessionId: "s1",
        kind: "operator",
        text: "and two",
      });
    } finally {
      process.kill(server, "SIGCONT");
    }
    const shown = async () => (await tmux.capture("dp-s1", 200)).join("\n");
    await eventually(async () => (await shown()).includes("GOT<<and two>>"), 20_000);
    await until(() => lastState() === "idle");
    expect((await shown()).match(/GOT<<late one>>/g)).toHaveLength(1);
    expect((await shown()).indexOf("late one")).toBeLessThan((await shown()).indexOf("and two"));
    expect(cloud.messages("session.ended")).toEqual([]);
  }, 60_000);

  test("abuse case: a message kept while tmux hung never answers a prompt that came up meanwhile", async () => {
    await open();
    const send = (text: string) =>
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "peer", text });
    send("please-wake");
    const shown = async () => (await tmux.capture("dp-s1", 200)).join("\n");
    await eventually(async () => (await shown()).includes("please-wake"), 10_000);
    await until(() => lastState() === "idle");
    const server = Number(
      await Bun.$`tmux -L ${tmuxSocketFor(join(root, "node"))} display -p ${"#{pid}"}`.text(),
    );
    process.kill(server, "SIGSTOP");
    try {
      send("kept one");
      await until(() => logged.some((l) => l.includes("typing failed")), 20_000);
      await Bun.write(join(root, "claude.wake"), "1");
      await Bun.sleep(1000);
    } finally {
      process.kill(server, "SIGCONT");
    }
    const ask = () => cloud.messages("session.state").findLast((m) => m.ask)?.ask;
    await until(() => ask() !== undefined, 20_000);
    await Bun.sleep(3000);
    expect(await shown()).not.toContain("CHOSE");
    expect(await shown()).not.toContain("kept one");
    // Answered by the operator, the message goes in.
    cloud.send({
      v: 1,
      type: "session.answer",
      sessionId: "s1",
      id: "a1",
      askId: ask()?.id as string,
      choice: "no",
      by: { kind: "operator", id: "u1", name: "Op" },
    });
    await eventually(async () => (await shown()).includes("kept one"), 20_000);
    expect(await shown()).not.toContain("CHOSE<<1>>");
  }, 60_000);

  test("abuse case: a turn that ends with a prompt on screen has no waiting message typed over it", async () => {
    await open();
    const send = (text: string) =>
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "peer", text });
    send("please-race");
    const shown = async () => (await tmux.capture("dp-s1", 200)).join("\n");
    await eventually(async () => (await shown()).includes("please-race"), 10_000);
    send("queued one");
    await Bun.write(join(root, "claude.wake"), "1");
    await until(() => logged.some((l) => l.includes("a message waits")), 20_000);
    await until(() => lastState() === "waiting", 20_000);
    await Bun.sleep(1000);
    expect(await shown()).not.toContain("CHOSE");
    expect(logged.join("\n")).not.toContain("queued one");
    cloud.send({
      v: 1,
      type: "session.answer",
      sessionId: "s1",
      id: "a1",
      askId: cloud.messages("session.state").findLast((m) => m.ask)?.ask?.id as string,
      choice: "no",
      by: { kind: "operator", id: "u1", name: "Op" },
    });
    await eventually(async () => (await shown()).includes("queued one"), 20_000);
    expect(await shown()).not.toContain("CHOSE<<1>>");
  }, 60_000);

  test("abuse case: no message is typed over a question of the CLI, and it goes in once that is gone", async () => {
    env.FAKE_QUESTION = MENUS.question.join("\n");
    await open();
    const send = (text: string) =>
      cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "peer", text });
    const shown = async () => (await tmux.capture("dp-s1", 200)).join("\n");
    const chose = () => Bun.file(join(root, "claude.chose")).exists();
    send("please-question");
    await eventually(async () => (await shown()).includes("Which color"), 10_000);
    send("queued one");
    await until(() => logged.some((l) => l.includes("a message waits")), 20_000);
    expect(await shown()).not.toContain("queued one");
    expect(await chose()).toBe(false);
    await tmux.keys("dp-s1", "Escape");
    await eventually(async () => (await shown()).includes("queued one"), 20_000);
    expect(await chose()).toBe(false);
  }, 60_000);

  test("abuse case: a question that comes up as a message is pasted is not answered by its Enter", async () => {
    env.FAKE_QUESTION = MENUS.plan.join("\n");
    await open();
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "operator",
      text: "please-over",
    });
    await until(() => logged.some((l) => l.includes("a prompt came up")), 20_000);
    await until(() => lastState() === "waiting", 20_000);
    expect(await Bun.file(join(root, "claude.chose")).exists()).toBe(false);
  }, 60_000);

  test("a node that dies before a message's Enter says so when it is back, and types nothing", async () => {
    await open();
    const enter = spyOn(tmux, "keys").mockImplementation(() => new Promise(() => {}));
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      kind: "operator",
      text: "cut short",
    });
    await until(() => enter.mock.calls.length > 0);
    await sessions.detach();
    enter.mockRestore();
    const typed = spyOn(tmux, "paste");
    sessions = newSessions();
    await sessions.restore();
    await until(() => lastState() === "waiting");
    expect(cloud.messages("session.state").at(-1)?.question).toContain("The node stopped while");
    expect(typed).not.toHaveBeenCalled();
    typed.mockRestore();
    // Sent from the terminal, it goes on as usual; and once sent, nothing is said of it again.
    await tmux.keys("dp-s1", "Enter");
    await until(() => lastState() === "idle", 10_000);
    cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "whole" });
    await eventually(async () =>
      (await tmux.capture("dp-s1", 100)).join("\n").includes("GOT<<whole>>"),
    );
    await until(() => lastState() === "idle", 10_000);
    await sessions.detach();
    sessions = newSessions();
    const told = states().length;
    await sessions.restore();
    // Its turn may still have been running when the node stopped: it is told busy, then idle.
    const since = () => states().slice(told);
    await until(() => since().at(-1)?.state === "idle", 10_000);
    expect(since().map((m) => m.state)).not.toContain("waiting");
  }, 40_000);

  test("a message tmux may still type is not typed again: the operator is told", async () => {
    await open();
    const paste = spyOn(tmux, "paste").mockRejectedValue(new PaneSilent(false));
    cloud.send({ v: 1, type: "session.send", sessionId: "s1", kind: "operator", text: "half" });
    await until(() => lastState() === "waiting");
    expect(cloud.messages("session.state").at(-1)?.question).toContain("look at its terminal");
    await Bun.sleep(600);
    expect(paste).toHaveBeenCalledTimes(1);
    paste.mockRestore();
  }, 30_000);

  test("abuse case: a start that comes while the sessions are being taken back takes no id", async () => {
    await open();
    await sessions.detach();
    const silent = spyOn(tmux, "panes").mockResolvedValue(undefined);
    const again = newSessions();
    await again.restore();
    silent.mockRestore();
    const gate = Promise.withResolvers<void>();
    const policy = spyOn(PermissionPolicy.prototype, "get").mockImplementationOnce(async () => {
      await gate.promise;
      return { default: "default", ceiling: "full" };
    });
    const restored = again.restore();
    await until(() => policy.mock.calls.length > 0);
    cloud.send(start({ id: "req9" }));
    expect((await cloud.waitFor("error", (m) => m.re === "req9")).code).toBe("exists");
    gate.resolve();
    await restored;
    policy.mockRestore();
    expect(again.tmuxName("s1")).toBe("dp-s1");
    await again.detach();
  }, 30_000);

  test("abuse case: a session that removed its own folder does not go on unseen", async () => {
    await open();
    await sessions.detach();
    await rm(join(root, "node", "sessions", "s1"), { recursive: true });
    const again = newSessions();
    await again.restore();
    expect(await tmux.list()).toEqual([]);
    expect(logged.join("\n")).toContain("record cannot be read");
    expect((await allEnded()).map((m) => m.reason)).toEqual(["stopped"]);
    await again.detach();
  }, 30_000);

  test("abuse case: the conversation of a session still being ended is nobody else's to take", async () => {
    await open();
    await sessions.detach();
    const of = (id: string) => join(root, "node", "sessions", id, "meta.json");
    const theirs = join(dirname(transcript), "0b9e6b0a-5f5c-4c52-9a53-4a8f6f6f0007.jsonl");
    await Bun.write(theirs, "");
    const mine = await Bun.file(of("s1")).json();
    await mkdir(dirname(of("s2")), { mode: 0o700 });
    await writePrivateFile(
      of("s2"),
      JSON.stringify({
        ...mine,
        start: { ...mine.start, sessionId: "s2", folder: join(root, "gone") },
        transcript: theirs,
      }),
    );
    const again = newSessions();
    const gate = Promise.withResolvers<Closed>();
    const closing = spyOn(again as unknown as { close: () => Promise<Closed> }, "close");
    closing.mockReturnValue(gate.promise);
    const restored = again.restore();
    await until(() => again.tmuxName("s1") !== undefined, 5000);
    const request = new Request("http://localhost/hooks/s1/Stop", {
      method: "POST",
      headers: { authorization: `Bearer ${mine.token}`, host: "localhost" },
      body: JSON.stringify({ transcript_path: theirs }),
    });
    expect((await mcp.handle(request, "unix")).status).toBeLessThan(300);
    await until(() => logged.join("\n").includes("another session's conversation"), 3000);
    gate.resolve({ silent: false, stuck: [], left: [] });
    await restored;
    expect((await Bun.file(of("s1")).json()).transcript).toBe(mine.transcript);
    closing.mockRestore();
    await again.detach();
  }, 30_000);

  test("a session's first process is written down, and carries its folder", async () => {
    if (!linux) return;
    await open();
    const dir = join(root, "node", "sessions", "s1");
    const pid = (await tmux.panesOf("dp-s1"))?.[0]?.pid;
    expect((await Bun.file(join(dir, "root.json")).json()).pid).toBe(pid);
    expect((await leftBy(dir)).map((p) => p.pid)).toContain(pid as number);
  }, 30_000);

  test("abuse case: a folder taken off while tmux is stuck ends what it holds at once", async () => {
    if (!linux) return;
    env.FAKE_CHILDREN = "child";
    await open();
    const all = await pids();
    await sessions.detach();
    const silent = [
      spyOn(tmux, "panes").mockResolvedValue(undefined),
      spyOn(tmux, "panesOf").mockResolvedValue(undefined),
    ];
    const again = newSessions();
    await again.restore();
    expect(all.some(running)).toBe(true);
    await node.allowList.remove(work);
    await until(() => !all.some(running), 10_000);
    for (const spy of silent) spy.mockRestore();
    await cloud.waitFor("session.ended", undefined, 10_000);
    await again.detach();
  }, 40_000);

  test("abuse case: with tmux stuck, a session's first process is known from its folder", async () => {
    if (!linux) return;
    const dir = join(root, "kept");
    await mkdir(dir, { mode: 0o700 });
    // In its tree and its terminal session, with nothing in its environment to show for it.
    const script = "env -i /bin/sleep 60 & echo $!; wait";
    const proc = Bun.spawn(["sh", "-c", script], {
      detached: true,
      stdout: "pipe",
      env: { ...process.env, DEVPIT_SESSION_DIR: dir },
    });
    const { value } = await proc.stdout.getReader().read();
    const child = Number(new TextDecoder().decode(value));
    started.push(proc.pid, child);
    await keepRoot(dir, rootOf(proc.pid) as Root);
    const silent = spyOn(tmux, "panesOf").mockResolvedValue(undefined);
    const loop = { everyMs: 10, leave: () => true };
    expect(await closeSurely(tmux, "dp-kept", { dir, revoked: true }, loop)).toBeUndefined();
    silent.mockRestore();
    expect([proc.pid, child].map(running)).toEqual([false, false]);
  }, 20_000);

  test("abuse case: while tmux is stuck, a start under the id of a session it holds is refused", async () => {
    await open();
    await sessions.detach();
    const silent = spyOn(tmux, "panes").mockResolvedValue(undefined);
    const again = newSessions();
    await again.restore();
    cloud.send(start({ id: "req9" }));
    expect((await cloud.waitFor("error", (m) => m.re === "req9")).code).toBe("exists");
    silent.mockRestore();
    expect(await Bun.file(join(root, "node", "sessions", "s1", "meta.json")).exists()).toBe(true);
    await again.detach();
  }, 30_000);

  test("abuse case: a node that starts while tmux is stuck ends what is no longer allowed", async () => {
    if (!linux) return;
    env.FAKE_CHILDREN = "child";
    await open();
    const all = await pids();
    await sessions.detach();
    await node.allowList.remove(work);
    const silent = [
      spyOn(tmux, "panes").mockResolvedValue(undefined),
      spyOn(tmux, "panesOf").mockResolvedValue(undefined),
    ];
    const again = newSessions();
    const restored = again.restore();
    await until(() => !all.some(running), 10_000);
    const folder = join(root, "node", "sessions", "s1", "meta.json");
    // Not ended for the cloud, nor forgotten, until tmux says so.
    expect(cloud.messages("session.ended")).toEqual([]);
    expect(await Bun.file(folder).exists()).toBe(true);
    for (const spy of silent) spy.mockRestore();
    expect((await cloud.waitFor("session.ended", undefined, 10_000)).reason).toBe("stopped");
    await restored;
    expect(await Bun.file(folder).exists()).toBe(false);
    expect(await tmux.list()).toEqual([]);
    await again.detach();
  }, 40_000);

  test("a node that starts while tmux is stuck loses no session: their files stay", async () => {
    await open();
    await sessions.detach();
    const silent = spyOn(tmux, "panes").mockResolvedValue(undefined);
    await sessions.restore();
    silent.mockRestore();
    expect(cloud.messages("session.ended")).toEqual([]);
    expect(await Bun.file(join(root, "node", "sessions", "s1", "meta.json")).exists()).toBe(true);
    expect(await tmux.list()).toEqual(["dp-s1"]);
  }, 30_000);

  test("tmux that does not answer says nothing about a session: it is not called lost", async () => {
    await open();
    const silent = spyOn(tmux, "panes").mockResolvedValue(undefined);
    await until(() => silent.mock.calls.length >= 3, 5000);
    expect(cloud.messages("session.ended")).toEqual([]);
    silent.mockRestore();
    await tmux.kill("dp-s1");
    expect((await cloud.waitFor("session.ended", undefined, 5000)).reason).toBe("lost");
  }, 30_000);

  test("ten idle sessions cost one question to tmux at a time, and no screen is read", async () => {
    node.noteCeiling({ maxSessions: 11, maxTurns: 4, maxExtractions: 1 });
    // One more than it takes: the last place is kept for the operator.
    const ids = Array.from({ length: 10 }, (_, i) => `i${i}`);
    for (const id of ids) cloud.send(start({ id, sessionId: id }));
    const idle = () =>
      new Set(
        cloud
          .messages("session.state")
          .filter((m) => m.state === "idle")
          .map((m) => m.sessionId),
      ).size;
    await until(() => idle() === 10, 40_000);
    await sleep(500);
    const asked = spyOn(tmux, "panes");
    const read = spyOn(tmux, "screen");
    const one = spyOn(tmux, "panesOf");
    await sleep(1500);
    expect(asked.mock.calls.length).toBeLessThanOrEqual(8);
    expect([read.mock.calls.length, one.mock.calls.length]).toEqual([0, 0]);
  }, 60_000);
});
