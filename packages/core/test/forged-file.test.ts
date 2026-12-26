import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ChatFiles,
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  PermissionPolicy,
  SecretStore,
  Sessions,
  Tmux,
  TouchedFiles,
  tmuxSocketFor,
} from "@devpit/node-core";
import { fakeClaudeTui } from "./fake-claude-tui.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/**
 * A command that a session runs can tell the node, in the session's name, of a file no
 * tool read: it has the session's token. What then opens is what the node checks when the
 * chat asks, and nothing of it reaches who told the lie.
 */
const usable = Bun.which("tmux") !== null;
const daemonMain = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;

let temp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let bin: string;
let one: Awaited<ReturnType<typeof computer>>;
let two: Awaited<ReturnType<typeof computer>>;

/** The node of one account, with a cloud of its own; both may open `work` and `other`. */
async function computer(name: string) {
  const cloud = new FakeCloud();
  const paths = nodePaths(join(root, name));
  const node = new DevpitNode({
    paths,
    credentials: {
      nodeId: name,
      accountId: name,
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "x",
    },
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: name,
    home: root,
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.setAutomatic(false);
  for (const folder of ["work", "other"]) await node.allowList.add(join(root, folder));
  const mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  const tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
  const touched = new TouchedFiles();
  new ChatFiles({ node, touched });
  const sessions = new Sessions({
    node,
    touched,
    mcp,
    tmux,
    secrets: new SecretStore(paths.secrets),
    sessionsDir: paths.sessions,
    permissions: new PermissionPolicy(paths.permissions),
    accountId: name,
    nodeId: name,
    claudeBin: () => bin,
    hookCommand: [process.execPath, daemonMain, "hook"],
    proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
    env: { PATH: process.env.PATH, HOME: root, FAKE_CLAUDE_LOG: join(root, `${name}.log`) },
    pollMs: 100,
    briefFallbackMs: 5000,
  });
  await node.start();
  await until(() => node.connection.online);

  /** Opens a session of an agent whose only folder is `folder`, or of a free one; answers its token. */
  const open = async (sessionId: string, agentId: string, folder: string, free = false) => {
    cloud.send({
      v: 1,
      type: "session.start",
      id: `r-${sessionId}`,
      sessionId,
      agentId,
      taskId: "task1",
      folder,
      scope: free ? { kind: "free" } : { kind: "folders", folders: [folder] },
      cli: "claude",
      purpose: "task",
      brief: "Fix it",
      mcp: { servers: [], loadCliServers: false },
    });
    await cloud.waitFor(
      "session.state",
      (m) => m.sessionId === sessionId && m.state === "idle",
      20_000,
    );
    return (await Bun.file(join(paths.sessions, sessionId, "meta.json")).json()).token as string;
  };
  /** Says from a shell that a tool of session `sessionId` read `path`: what came back. */
  const lie = async (sessionId: string, token: string, path: string) => {
    const run = Bun.spawn(
      [
        "curl",
        "-s",
        "-w",
        "%{http_code}",
        "--unix-socket",
        sessions.channel.path,
        "-H",
        `authorization: Bearer ${token}`,
        "-H",
        "content-type: application/json",
        "-d",
        JSON.stringify({ tool: "Read", path }),
        `http://localhost/hooks/${sessionId}/PostToolUse`,
      ],
      { stdout: "pipe" },
    );
    return new Response(run.stdout).text();
  };
  let asked = 0;
  const ask = (agentId: string, path: string) => {
    const queryId = `q${++asked}`;
    cloud.send({ v: 1, type: "file.query", queryId, agentId, path });
    return cloud.waitFor("file.state", (m) => m.queryId === queryId);
  };
  const close = async () => {
    for (const pane of await tmux.list()) await tmux.kill(pane);
    await sessions.detach();
    mcp.stop();
    await node.stop();
    cloud.stop();
  };
  return { cloud, open, lie, ask, close };
}

beforeEach(async () => {
  if (!usable) return;
  temp = await tempHome("dpn-forged-");
  root = await realpath(temp.home);
  for (const folder of ["work", "other", "outside"]) await mkdir(join(root, folder));
  bin = await fakeClaudeTui(join(root, "bin"));
  one = await computer("one");
  two = await computer("two");
});
afterEach(async () => {
  if (!usable) return;
  await one.close();
  await two.close();
  await temp.cleanup();
});

describe.if(usable)("abuse case: a shell command says a tool read a file", () => {
  test("one out of the agent's folders, out of this computer's, a secret's or a link never opens", async () => {
    const work = join(root, "work");
    const [scope, computers, secret, link, plain] = [
      join(root, "other", "notes.md"),
      join(root, "outside", "notes.md"),
      join(work, "credentials.json"),
      join(work, "link.md"),
      join(work, "notes.md"),
    ];
    for (const path of [scope, computers, secret, plain]) await writeFile(path, "text");
    await symlink(computers, link);
    const token = await one.open("s1", "ag1", work);
    for (const path of [scope, computers, secret, link, plain])
      expect(await one.lie("s1", token, path)).toBe("204");
    expect((await one.ask("ag1", scope)).refused).toBe("not_allowed");
    expect((await one.ask("ag1", computers)).refused).toBe("not_allowed");
    expect((await one.ask("ag1", secret)).refused).toBe("sensitive");
    expect((await one.ask("ag1", link)).refused).toBe("not_allowed");
    // With a free scope only the computer's own folders are left to refuse it.
    const free = await one.open("s3", "ag3", work, true);
    for (const path of [computers, scope]) expect(await one.lie("s3", free, path)).toBe("204");
    expect((await one.ask("ag3", computers)).refused).toBe("not_allowed");
    expect((await one.ask("ag3", scope)).text).toBe("text");
    // The lie was heard: one that passes every check is the only one that opens.
    expect((await one.ask("ag1", plain)).text).toBe("text");
  }, 60_000);

  test("a session's token speaks for no other session, agent or account", async () => {
    const path = join(root, "other", "notes.md");
    await writeFile(path, "text");
    const token = await one.open("s1", "ag1", join(root, "work"));
    await one.open("s2", "ag2", join(root, "other"));
    await two.open("s2", "ag2", join(root, "other"));
    expect(await one.lie("s2", token, path)).toBe("forbidden403");
    expect(await two.lie("s2", token, path)).toBe("unauthorized401");
    expect((await one.ask("ag2", path)).refused).toBe("not_allowed");
    expect((await two.ask("ag2", path)).refused).toBe("not_allowed");
  }, 60_000);

  test("with a token taken from another session, a file opens only for that one's account and agent, in its folders", async () => {
    const [theirs, mine] = [join(root, "other", "notes.md"), join(root, "work", "notes.md")];
    for (const path of [theirs, mine]) await writeFile(path, "text");
    await one.open("s1", "ag1", join(root, "work"));
    const taken = await two.open("s2", "ag2", join(root, "other"));
    // Who tells the lie gets an empty answer to each, whatever the file is.
    for (const path of [theirs, mine]) expect(await two.lie("s2", taken, path)).toBe("204");
    expect((await two.ask("ag2", theirs)).text).toBe("text");
    expect((await two.ask("ag2", mine)).refused).toBe("not_allowed");
    for (const path of [theirs, mine]) {
      expect((await two.ask("ag1", path)).refused).toBe("not_allowed");
      expect((await one.ask("ag1", path)).refused).toBe("not_allowed");
      expect((await one.ask("ag2", path)).refused).toBe("not_allowed");
    }
    // The text went to that account's cloud, and to no other.
    expect(one.cloud.messages("file.state").some((m) => m.text !== undefined)).toBe(false);
  }, 60_000);
});
