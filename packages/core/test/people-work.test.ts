import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  ChatFiles,
  ClosedSessions,
  DevpitNode,
  exec,
  forwardThrough,
  McpCommands,
  McpServer,
  nodePaths,
  People,
  PermissionPolicy,
  SecretStore,
  Sessions,
  Tmux,
  TouchedFiles,
  Turns,
  tmuxSocketFor,
} from "@devpit/node-core";
import type { SessionStart, SessionState, TurnStart } from "@devpit/protocol";
import { fakeBin } from "./fake-bin.ts";
import { fakeClaude } from "./fake-claude.ts";
import { fakeClaudeTui } from "./fake-claude-tui.ts";
import { eventually, FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * The work of a team's people, with a stand-in for bubblewrap that only records
 * what it was asked to show: what it really holds is in people-real.test.ts.
 */
const usable = process.platform === "linux" && Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let temp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let work: string;
let cloud: FakeCloud;
let node: DevpitNode;
let mcp: McpServer;
let tmux: Tmux;
let people: People;
let turns: Turns;
let sessions: Sessions;
let sessionsOptions: ConstructorParameters<typeof Sessions>[0];
/** The barrier lets something through from now on. */
let broken = false;
let closed: ClosedSessions;
let paths: ReturnType<typeof nodePaths>;
let turnBin: string;
let sessionBin: string;

/** A fake CLI that knows its test by itself: nothing of it passes through the person's environment. */
async function cli(name: string, real: string, mode = "ok"): Promise<string> {
  return fakeBin(
    join(root, name),
    "claude",
    `export FAKE_CLAUDE_LOG="${join(root, name)}/log" FAKE_CLAUDE_MODE="${mode}"
env > "${join(root, name)}/env"
exec "${real}" "$@"`,
  );
}

beforeEach(async () => {
  if (!usable) return;
  broken = false;
  temp = await tempHome("dpn-pw-");
  root = await realpath(temp.home);
  work = join(root, "work");
  await mkdir(work);
  paths = nodePaths(join(root, "node"));
  await mkdir(paths.home, { mode: 0o700 });
  const bwrap = await fakeBin(
    join(root, "bwrap-bin"),
    "bwrap",
    `printf '%s\\n' "$*" >> "${join(root, "bwrap.calls")}"
case "$*" in *people-probe*) echo '[]'; exit 0;; esac
while [ "$1" != "people-enter" ]; do
  [ "$1" = "--chdir" ] && cd "$2"
  shift
done
shift 2
exec "$@"`,
  );
  turnBin = await cli("turn", await fakeClaude(join(root, "real-turn")));
  sessionBin = await cli("session", await fakeClaudeTui(join(root, "real-session")));
  cloud = new FakeCloud({ capabilities: ["queue"] });
  node = new DevpitNode({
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
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.add(work);
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  const env = { PATH: process.env.PATH, HOME: root, GITHUB_TOKEN: "the-owners" };
  people = new People({
    dir: paths.people,
    home: paths.home,
    env,
    claudeBin: () => turnBin,
    self: [process.execPath, daemonMain],
    bwrap: () => bwrap,
    exec: async (cmd, options) =>
      broken && cmd.includes("people-probe")
        ? { code: 0, stdout: '["a file of another"]', stderr: "", timedOut: false }
        : exec(cmd, options),
  });
  await people.give(true);
  expect(await people.look()).toBeUndefined();
  closed = new ClosedSessions(join(paths.home, "closed.json"));
  const common = { node, mcp, people, accountId: "acc1", nodeId: "n1", env };
  turns = new Turns({
    ...common,
    secrets: new SecretStore(paths.secrets),
    commands: new McpCommands(paths.mcpCommands),
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    claudeBin: () => turnBin,
  });
  const touched = new TouchedFiles();
  new ChatFiles({ node, touched });
  sessionsOptions = {
    ...common,
    touched,
    tmux,
    closed,
    secrets: new SecretStore(paths.secrets),
    sessionsDir: paths.sessions,
    permissions: new PermissionPolicy(paths.permissions),
    claudeBin: () => sessionBin,
    hookCommand: [process.execPath, daemonMain, "hook"],
    proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
    pollMs: 100,
    briefFallbackMs: 5000,
  };
  sessions = new Sessions(sessionsOptions);
  node.on("person.left", ({ personId }) =>
    people.left(personId, async () => {
      await Promise.all([turns.endPerson(personId), sessions.endPerson(personId)]);
    }),
  );
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  if (!usable) return;
  turns.stopAll();
  for (const name of await tmux.list()) await tmux.kill(name);
  await sessions.detach();
  mcp.stop();
  await node.stop();
  cloud.stop();
  await temp.cleanup();
});

const turn = (turnId: string, personId?: string, cliSessionId?: string): TurnStart => ({
  v: 1,
  type: "turn.start",
  turnId,
  taskId: "task1",
  ...(personId ? { personId } : {}),
  agent: {
    id: "ag1",
    type: "assistant",
    name: "Main",
    prompt: "Be brief.",
    cli: "claude",
    ...(cliSessionId ? { cliSessionId } : {}),
  },
  input: { source: "operator", text: "hi" },
  mcp: { servers: [], loadCliServers: false },
});
const session = (sessionId: string, personId?: string, resume?: boolean): SessionStart => ({
  v: 1,
  type: "session.start",
  id: `req-${sessionId}-${personId}`,
  sessionId,
  agentId: "tech1",
  taskId: "task1",
  ...(personId ? { personId } : {}),
  folder: work,
  cli: "claude",
  purpose: "task",
  brief: "Fix it",
  mcp: { servers: [], loadCliServers: false },
  ...(resume ? { resume } : {}),
});
const done = (turnId: string) => cloud.waitFor("turn.done", (m) => m.turnId === turnId, 15_000);
const idle = (sessionId: string) =>
  until(
    () =>
      cloud.messages("session.state").some((m) => m.sessionId === sessionId && m.state === "idle"),
    20_000,
  );
const read = (...path: string[]) => Bun.file(join(root, ...path)).text();
const each = () => readdir(join(paths.people, "each"));

describe.if(usable)("the work of a team's person", () => {
  test("a turn runs behind the barrier, in their own folder and with nothing of the owner's", async () => {
    cloud.send(turn("t1", "ana"));
    expect((await done("t1")).status).toBe("ok");
    const env = await read("turn", "env");
    expect(env).toContain(`CLAUDE_CONFIG_DIR=${join(paths.people, "each")}`);
    expect(env).not.toContain("the-owners");
    expect(await read("bwrap.calls")).toContain("people-enter");
    expect(existsSync(join(paths.agents, "ag1"))).toBe(false);
  }, 30_000);

  test("without a person, a turn runs as it always did", async () => {
    const before = await read("bwrap.calls");
    cloud.send(turn("t1"));
    expect((await done("t1")).status).toBe("ok");
    expect(await read("bwrap.calls")).toBe(before);
    expect(await read("turn", "env")).toContain("the-owners");
  }, 30_000);

  test("on a computer that does not keep people apart, nothing starts for one", async () => {
    await people.give(false);
    await people.look();
    cloud.send(turn("t1", "ana"));
    expect((await done("t1")).error?.code).toBe("people_not_apart");
    cloud.send(session("s1", "ana"));
    expect((await cloud.waitFor("error", (m) => m.re === "req-s1-ana")).code).toBe(
      "people_not_apart",
    );
    expect(await tmux.list()).toEqual([]);
    expect(existsSync(join(root, "turn", "log.stdin"))).toBe(false);
  }, 30_000);

  test("the last place for turns is the owner's: a person's message waits though it is free, and the owner's runs", async () => {
    node.settings.ceiling = { ...node.settings.ceiling, maxTurns: 2 };
    turnBin = await cli("slow", join(root, "real-turn", "claude"), "sleep");
    const heard = (id: string, queued: boolean) =>
      cloud.waitFor(
        "turn.event",
        (m) => m.turnId === id && (m.event.kind === "queued") === queued,
        15_000,
      );
    cloud.send(turn("t1", "ana"));
    await heard("t1", false);
    cloud.send(turn("t2", "bia"));
    await heard("t2", true);
    cloud.send(turn("mine"));
    await heard("mine", false);
    expect(cloud.messages("turn.done")).toEqual([]);
  }, 40_000);

  test("the last place for sessions is the owner's: a person's waits though it is free, and the owner's opens", async () => {
    node.settings.ceiling = { ...node.settings.ceiling, maxSessions: 4 };
    const open = (id: string, personId?: string) =>
      cloud.send({ ...session(id, personId), agentId: `of-${id}`, priority: "operator" });
    const state = (id: string, is: (m: SessionState) => boolean) =>
      cloud.waitFor("session.state", (m) => m.sessionId === id && is(m), 20_000);
    for (const id of ["s1", "s2", "s3"]) {
      open(id, "ana");
      await state(id, (m) => m.state !== "starting");
    }
    open("s4", "bia");
    await state("s4", (m) => m.queued?.reason === "limit");
    open("mine");
    await state("mine", (m) => m.state !== "starting");
    expect(await tmux.list()).toHaveLength(4);
  }, 60_000);

  test("one agent takes a turn of each person at once, and of one person one at a time", async () => {
    turnBin = await cli("slow", join(root, "real-turn", "claude"), "sleep");
    cloud.send(turn("t1", "ana"));
    cloud.send(turn("t2", "bia"));
    await Promise.all(
      ["t1", "t2"].map((id) => cloud.waitFor("turn.event", (m) => m.turnId === id, 15_000)),
    );
    cloud.send(turn("t3", "ana"));
    expect((await done("t3")).error?.code).toBe("busy");
    // Ending one leaves the other running.
    cloud.send({ v: 1, type: "turn.cancel", turnId: "t1" });
    expect((await done("t1")).status).not.toBe("ok");
    expect(cloud.messages("turn.done").some((m) => m.turnId === "t2")).toBe(false);
  }, 40_000);

  test("a turn does not go on with the conversation of another", async () => {
    const ana = await people.of("ana");
    await mkdir(join(ana.place.config, "projects", "p"), { recursive: true });
    await writeFile(join(ana.place.config, "projects", "p", "hers.jsonl"), "{}\n");
    cloud.send(turn("t1", "bia", "hers"));
    expect((await done("t1")).error?.code).toBe("conversation_of_another");
    cloud.send(turn("t2", "ana", "hers"));
    expect((await done("t2")).status).toBe("ok");
  }, 30_000);

  test("a session tells the node its state by the people's own socket", async () => {
    cloud.send(session("s1", "ana"));
    await idle("s1");
    const env = await read("session", "env");
    expect(env).toContain(`DEVPIT_NODE_SOCKET=${people.channelPath}`);
    expect(env).not.toContain("the-owners");
    const meta = await Bun.file(join(paths.sessions, "s1", "meta.json")).json();
    expect(meta.login.apart).toBe(true);
    // None of the account's or the project's own MCP servers.
    expect(await read("bwrap.calls")).toContain("--strict-mcp-config");
  }, 40_000);

  test("abuse case: what a person's session says it read, its agent's chat never opens", async () => {
    const path = join(work, "notes.md");
    await writeFile(path, "text");
    cloud.send(session("s1", "ana"));
    cloud.send(session("s2"));
    for (const id of ["s1", "s2"]) await idle(id);
    const settings = await Bun.file(join(paths.sessions, "s1", "settings.json")).json();
    expect(settings.hooks.PostToolUse).toBeUndefined();
    let asked = 0;
    const lieAndAsk = async (id: string) => {
      const { token, channel } = await Bun.file(join(paths.sessions, id, "meta.json")).json();
      const { status } = await fetch(`http://localhost/hooks/${id}/PostToolUse`, {
        unix: channel,
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ tool: "Read", path }),
      });
      expect(status).toBe(204);
      const queryId = `q${++asked}`;
      cloud.send({ v: 1, type: "file.query", queryId, agentId: "tech1", path });
      return cloud.waitFor("file.state", (m) => m.queryId === queryId);
    };
    expect((await lieAndAsk("s1")).refused).toBe("not_allowed");
    // The same words from the owner's session of that agent do count.
    expect((await lieAndAsk("s2")).text).toBe("text");
  }, 30_000);

  test("an agent's turn for one person reads no session of another's, nor of the owner's", async () => {
    cloud.send(session("s1", "bia"));
    cloud.send(session("s2"));
    await Promise.all([idle("s1"), idle("s2")]);
    const asks = async (tool: string, sessionId: string, personId?: string) => {
      const token = mcp.grant({
        category: "technical",
        accountId: "acc1",
        agentId: "tech1",
        turnId: "t1",
        ...(personId ? { personId } : {}),
      });
      const said = await fetch(mcp.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: { sessionId } },
        }),
      });
      return said.text();
    };
    for (const tool of ["session_screen", "session_transcript"]) {
      for (const [id, who] of [
        ["s1", "ana"],
        ["s1", undefined],
        ["s2", "bia"],
      ] as const)
        expect(await asks(tool, id, who)).toContain("No session of yours");
      expect(await asks(tool, "s1", "bia")).not.toContain("No session of yours");
      expect(await asks(tool, "s2")).not.toContain("No session of yours");
    }
  }, 40_000);

  test("a person's MCP server is shown where it starts", async () => {
    await new McpCommands(paths.mcpCommands).allow({ argv: ["/usr/bin/true"], env: {} });
    const mcpOf = {
      servers: [{ name: "x", transport: "stdio", command: "/usr/bin/true", args: [], env: {} }],
      loadCliServers: false,
    } as unknown as TurnStart["mcp"];
    cloud.send({ ...turn("t1", "ana"), mcp: mcpOf });
    expect(await done("t1")).toMatchObject({ status: "ok" });
    const start = /\/\S*\.stdio-start\/[0-9a-f]+/.exec(await read("turn", "log.mcp.json"))?.[0];
    expect(start).toBeDefined();
    expect(await read("bwrap.calls")).toContain(`--ro-bind ${start?.replace(/".*/, "")} `);
  }, 30_000);

  test("a secret of the owner's is given to no person's process", async () => {
    const server = { name: "x", transport: "stdio" as const, command: "srv", args: [] };
    const mcp = {
      servers: [{ ...server, env: { KEY: "${secret:NAME}" } }],
      loadCliServers: false,
    } as unknown as TurnStart["mcp"];
    cloud.send({ ...turn("t1", "ana"), mcp });
    expect((await done("t1")).error?.code).toBe("secret_not_allowed");
    cloud.send({ ...session("s1", "ana"), mcp });
    const error = await cloud.waitFor("error", (m) => m.re === "req-s1-ana", 15_000);
    expect(error.code).toBe("secret_not_allowed");
  }, 30_000);

  test("a node that starts where people are no longer apart ends their sessions, not the owner's", async () => {
    cloud.send(session("s1", "ana"));
    cloud.send(session("s2"));
    await Promise.all([idle("s1"), idle("s2")]);
    await sessions.detach();
    broken = true;
    expect((await people.look())?.code).toBe("barrier_leaks");
    sessions = new Sessions(sessionsOptions);
    await sessions.restore();
    await until(() => cloud.messages("session.ended").some((m) => m.sessionId === "s1"), 20_000);
    expect(await tmux.list()).toEqual(["dp-s2"]);
  }, 60_000);

  test("a closed session opens again only for who began it", async () => {
    const ana = await people.of("ana");
    await closed.keep("s1", {
      accountId: "acc1",
      agentId: "tech1",
      folder: work,
      cliSessionId: "c1",
      transcript: join(ana.place.config, "projects", "p", "c1.jsonl"),
      login: { profile: "team", configDir: ana.place.config, apart: true },
      personId: "ana",
    });
    for (const other of ["bia", undefined]) {
      cloud.send(session("s1", other, true));
      const error = await cloud.waitFor("error", (m) => m.re === `req-s1-${other}`);
      expect(error.code).toBe("conversation_of_another");
    }
    expect(await tmux.list()).toEqual([]);
  }, 30_000);

  test("who leaves has their turn and session ended and their folder deleted, and nobody else", async () => {
    turnBin = await cli("slow", join(root, "real-turn", "claude"), "sleep");
    cloud.send(session("s1", "ana"));
    cloud.send(session("s2", "bia"));
    await Promise.all([idle("s1"), idle("s2")]);
    cloud.send(turn("t1", "ana"));
    await cloud.waitFor("turn.event", (m) => m.turnId === "t1", 15_000);
    const [ana, bia] = [await people.of("ana"), await people.of("bia")];
    cloud.send({ v: 1, type: "person.left", personId: "ana" });
    expect((await done("t1")).status).not.toBe("ok");
    await until(() => !existsSync(ana.dir), 20_000);
    expect(await tmux.list()).toEqual(["dp-s2"]);
    expect(existsSync(bia.dir)).toBe(true);
    // Moved out of its place first, then deleted: only bia's is left once that is done.
    await eventually(async () => (await each()).length === 1, 20_000);
    expect(await each()).toEqual([basename(bia.dir)]);
    // Told again, it finds nothing to do.
    cloud.send({ v: 1, type: "person.left", personId: "ana" });
    cloud.send(turn("t2"));
    await cloud.waitFor("turn.event", (m) => m.turnId === "t2", 15_000);
    expect(await tmux.list()).toEqual(["dp-s2"]);
  }, 60_000);
});
