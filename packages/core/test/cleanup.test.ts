import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  Cleanup,
  Clock,
  Conversations,
  DevpitNode,
  diskUse,
  nodePaths,
  removeTree,
  sizeOf,
  writePrivateFile,
} from "@devpit/node-core";
import { AGENTS_CLEANUP } from "@devpit/protocol";
import { eventually, FakeCloud, sleep, until } from "./fake-cloud.ts";
import { FakeTime } from "./fake-time.ts";
import { tempHome } from "./helpers.ts";

const posix = process.platform !== "win32";
const DAY = 24 * 60 * 60_000;

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let claude: string;
let project: string;
let paths: ReturnType<typeof nodePaths>;
let time: FakeTime;
let clock: Clock;
let cloud: FakeCloud;
let node: DevpitNode;
let cleanup: Cleanup;
let busy: Set<string>;
let cleared: number;
let capabilities: string[];

/** Where Claude Code keeps what ran in `folder`. */
const keptFor = (folder: string, config = claude) =>
  join(config, "projects", folder.replace(/[^A-Za-z0-9]/g, "-"));
const agentFolder = (id: string) => join(paths.agents, id);

async function write(path: string, text = "x"): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, text);
  return path;
}

/** An agent that had conversations here, as the node and Claude Code leave them. */
async function agent(id: string, ...conversations: string[]) {
  const files = [
    await write(join(agentFolder(id), "notes.md")),
    await write(join(paths.run, "agents", id, "mcp.json")),
  ];
  for (const one of conversations) {
    files.push(await write(join(keptFor(agentFolder(id)), `${one}.jsonl`)));
    files.push(await write(join(keptFor(agentFolder(id)), one, "tool-results", "a.txt")));
  }
  await new Conversations(join(paths.conversations, `${id}.json`)).remember(conversations, claude);
  files.push(join(paths.conversations, `${id}.json`));
  return files;
}

const there = (files: string[]) => files.map((path) => existsSync(path));
const asked = () => cloud.messages("agents.kept");

/** The day's question, once the cloud has it. */
async function question() {
  const before = asked().length;
  time.advance(before ? DAY : 10 * 60_000);
  await until(() => asked().length > before);
  return asked().at(-1) as NonNullable<ReturnType<typeof asked>[0]>;
}
const answer = (queryId: string, ...agentIds: string[]) =>
  cloud.send({ v: 1, type: "agents.removed", queryId, agentIds });

beforeEach(async () => {
  home = await tempHome("dpn-clean-");
  root = await realpath(home.home);
  claude = join(root, ".claude");
  project = join(root, "work", "app");
  paths = nodePaths(join(root, "node"));
  await mkdir(project, { recursive: true });
  time = new FakeTime();
  clock = new Clock(time);
  busy = new Set();
  cleared = 0;
  capabilities = [AGENTS_CLEANUP];
  cloud = new FakeCloud({
    onHello: () => ({
      v: 1,
      type: "welcome",
      nodeId: "n1",
      accountId: "acc1",
      heartbeatSec: 30,
      capabilities,
    }),
  });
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
  cleanup = new Cleanup({
    node,
    clock,
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    turnsDir: join(paths.run, "agents"),
    busy: (id) => busy.has(id),
    clearSessions: async () => {
      cleared++;
      return 1;
    },
  });
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await cleanup.stop();
  clock.stop();
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

test("what was kept of an agent the cloud deleted goes; the other agents' stays", async () => {
  const gone = await agent("a1", "c-1", "c-2");
  const stays = await agent("a2", "c-3");
  const { queryId, agentIds } = await question();
  expect(agentIds).toEqual(["a1", "a2"]);
  answer(queryId, "a1");
  await eventually(async () => there(gone).every((is) => !is));
  expect(existsSync(agentFolder("a1"))).toBe(false);
  expect(existsSync(keptFor(agentFolder("a1")))).toBe(false);
  expect(there(stays)).toEqual(stays.map(() => true));
  expect((await question()).agentIds).toEqual(["a2"]);
});

test("abuse case: no project and no conversation of the person is touched", async () => {
  const gone = await agent("a1", "c-1");
  const persons = [
    await write(join(project, "main.ts")),
    // One the person has in a project, under an id the node knows too.
    await write(join(keptFor(project), "c-1.jsonl")),
    await write(join(keptFor(project), "c-9.jsonl")),
    // One the person began in the agent's own folder.
    await write(join(keptFor(agentFolder("a1")), "theirs.jsonl")),
    await write(join(claude, "settings.json")),
    await write(join(claude, "history.jsonl")),
  ];
  // What the agent left there may lead anywhere.
  const link = posix ? "dir" : "junction";
  await symlink(project, join(agentFolder("a1"), "app"), link);
  await symlink(project, join(keptFor(agentFolder("a1")), "c-1", "app"), link);
  const { queryId } = await question();
  answer(queryId, "a1");
  await eventually(async () => there(gone).every((is) => !is));
  expect(there(persons)).toEqual(persons.map(() => true));
});

test("abuse case: a record that names a path, or a folder that is a link, leads nowhere", async () => {
  if (!posix) return;
  const outside = await write(join(root, "work", "keep.jsonl"));
  const linked = await write(join(project, "c-2.jsonl"));
  await agent("a1");
  await agent("a2");
  await mkdir(dirname(keptFor(agentFolder("a2"))), { recursive: true });
  await symlink(project, keptFor(agentFolder("a2")));
  await mkdir(paths.conversations, { recursive: true, mode: 0o700 });
  for (const [id, made] of [
    ["a1", { "../../../work/keep": claude }],
    ["a2", { "c-2": claude }],
  ] as const)
    await writePrivateFile(join(paths.conversations, `${id}.json`), JSON.stringify(made));
  const { queryId } = await question();
  answer(queryId, "a1", "a2");
  await eventually(async () => !existsSync(agentFolder("a2")) && !existsSync(agentFolder("a1")));
  expect(there([outside, linked, join(project)])).toEqual([true, true, true]);
});

test("an answer deletes only what was asked about, once, and nothing without a question", async () => {
  const files = await agent("a1", "c-1");
  answer("never-asked", "a1");
  const { queryId } = await question();
  const later = await agent("a2", "c-2");
  answer("another", "a1");
  answer(queryId, "a2", "unknown");
  answer(queryId, "a1");
  await sleep(200);
  expect(there([...files, ...later])).toEqual([...files, ...later].map(() => true));
});

test("an agent with a session or a turn open keeps all, and is asked about again", async () => {
  const files = await agent("a1", "c-1");
  busy.add("a1");
  const first = await question();
  answer(first.queryId, "a1");
  await sleep(200);
  expect(there(files)).toEqual(files.map(() => true));
  busy.clear();
  const second = await question();
  expect(second.agentIds).toEqual(["a1"]);
  answer(second.queryId, "a1");
  await eventually(async () => there(files).every((is) => !is));
});

test("a cloud that does not know of it is asked nothing; sessions' folders are cleared all the same", async () => {
  capabilities = [];
  cloud.dropAll();
  await until(() => node.connection.online && !node.cloudCan(AGENTS_CLEANUP), 10_000);
  await agent("a1", "c-1");
  time.advance(10 * 60_000);
  await eventually(async () => cleared === 1);
  expect(asked()).toEqual([]);
  // Once it does, the day's question goes with its welcome.
  capabilities = [AGENTS_CLEANUP];
  cloud.dropAll();
  await until(() => asked().length === 1, 10_000);
});

test.if(posix)(
  "a folder a program made read-only goes; what its links lead to stays as it is",
  async () => {
    const tree = join(root, "tree");
    await write(join(tree, "cache", "pkg", "file.go"));
    await chmod(project, 0o755);
    await write(join(project, "main.ts"));
    await symlink(project, join(tree, "cache", "link"));
    for (const path of ["cache/pkg/file.go", "cache/pkg", "cache"])
      await chmod(join(tree, path), path.endsWith(".go") ? 0o444 : 0o555);
    await removeTree(tree);
    expect(existsSync(tree)).toBe(false);
    expect(await readdir(project)).toEqual(["main.ts"]);
    expect(((await Bun.file(project).stat()).mode & 0o777).toString(8)).toBe("755");
    await removeTree(join(root, "never"));
  },
);

test("what it takes on the disk: its own, and its agents' conversations, never the person's", async () => {
  await agent("a1", "c-1");
  const mine = join(keptFor(agentFolder("a1")), "c-1.jsonl");
  await write(mine, "y".repeat(300_000));
  await write(join(keptFor(project), "c-9.jsonl"), "z".repeat(5_000_000));
  const use = await diskUse({
    home: paths.home,
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
  });
  expect(use.conversations).toBeGreaterThanOrEqual(300_000);
  expect(use.conversations).toBeLessThan(1_000_000);
  expect(use.home).toBe(await sizeOf(paths.home));
  expect(use).not.toHaveProperty("versions");
});
