import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CloudMemory,
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  Readings,
  SecretStore,
  Turns,
  turnInput,
} from "@devpit/node-core";
import type { TurnStart } from "@devpit/protocol";
import * as files from "../src/files.ts";
import { markData } from "../src/mcp/data.ts";
import { OutsideMarks } from "../src/memory/outside.ts";
import { fakeBin } from "./fake-bin.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

/** Answers once the file `go` is there. Its conversation's file says it read nothing from outside. */
const CLI = `
[ "$1" = auth ] && { echo '{"loggedIn":true}'; exit 0; }
read -r line
mkdir -p "$HOME/.claude/projects/x"
echo '{"type":"user","message":{"role":"user","content":"hi"}}' > "$HOME/.claude/projects/x/conv-1.jsonl"
echo '{"type":"system","subtype":"init","session_id":"conv-1","permissionMode":"dontAsk","tools":["mcp__devpit__x"],"mcp_servers":[{"name":"devpit","status":"connected"}]}'
while [ ! -e "$HOME/go" ]; do sleep 0.02; done
echo '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"conv-1"}'
`;

type Marker = (of: { category: "normal"; turnId: string }) => Promise<unknown>;
let home: Awaited<ReturnType<typeof tempHome>>;
let cloud: FakeCloud;
let node: DevpitNode | undefined;
let mcp: McpServer;
let turns: Turns;
let marks: Marker;

/** The node, as it starts each time on the same computer. */
async function begin(): Promise<void> {
  const bin = await fakeBin(join(home.home, "bin"), "claude", CLI);
  const paths = nodePaths(join(home.home, "node"));
  cloud = new FakeCloud();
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
  mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  turns = new Turns({
    node,
    mcp,
    secrets: new SecretStore(paths.secrets),
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    accountId: "acc1",
    nodeId: "n1",
    claudeBin: () => bin,
    env: { PATH: "/usr/bin:/bin", HOME: home.home },
    cloudMemory: {
      marking: (marker: Marker) => {
        marks = marker;
      },
    } as unknown as CloudMemory,
  });
  await node.start();
  await until(() => node?.connection.online === true);
}
async function end(): Promise<void> {
  await turns.stopAll();
  mcp.stop();
  await node?.stop();
  cloud.stop();
}

beforeEach(async () => {
  home = await tempHome("dpn-outside-");
  await mkdir(join(home.home, ".claude"));
  await begin();
});
afterEach(async () => {
  await end();
  await home.cleanup();
});

/** A turn up to where its CLI works: what the memory is told of it then, and how to let it end. */
async function turn(turnId: string, source: TurnStart["input"]["source"], resume?: string) {
  cloud.send({
    v: 1,
    type: "turn.start",
    turnId,
    agent: {
      id: "a1",
      type: "normal",
      name: "A",
      prompt: "p",
      cli: "claude",
      ...(resume ? { cliSessionId: resume } : {}),
    },
    input: { source, text: "hello" },
    mcp: { servers: [], loadCliServers: false },
  });
  await cloud.waitFor("turn.event", (m) => m.turnId === turnId);
  return marks({ category: "normal", turnId });
}
const finish = async (turnId: string) => {
  await writeFile(join(home.home, "go"), "");
  const done = await cloud.waitFor("turn.done", (m) => m.turnId === turnId);
  expect(done.status).toBe("ok");
  await Bun.file(join(home.home, "go")).delete();
};

test("a conversation the operator alone spoke in is said to have read nothing from outside", async () => {
  expect(await turn("t1", "operator")).toEqual({ outside: false });
  await finish("t1");
  expect(await turn("t2", "operator", "conv-1")).toEqual({ outside: false });
});

test("what a NanoBot brought still marks the conversation in its next turns", async () => {
  expect(await turn("t1", "nanobot")).toEqual({});
  await finish("t1");
  expect(await turn("t2", "operator", "conv-1")).toEqual({});
});

test("and after the node stopped in the middle of that turn", async () => {
  expect(await turn("t1", "nanobot")).toEqual({});
  await end();
  await begin();
  expect(await turn("t2", "operator", "conv-1")).toEqual({});
});

test("a list that cannot be read, or is full, says nothing is known", async () => {
  const path = join(home.home, "marks.json");
  const all = new OutsideMarks(path);
  await all.mark(["one"]);
  expect([await all.of("one"), await all.of("two")]).toEqual([true, false]);
  expect(await new OutsideMarks(path).of("one")).toBe(true);
  await writeFile(path, JSON.stringify(Array.from({ length: 4096 }, (_, i) => `c${i}`)));
  expect(await new OutsideMarks(path).of("two")).toBeUndefined();
  await writeFile(path, "{");
  expect(await new OutsideMarks(path).of("one")).toBeUndefined();
});

test("a conversation a NanoBot spoke in before there was a list is told by its file", async () => {
  const path = join(home.home, "old.jsonl");
  const said = (source: TurnStart["input"]["source"]) =>
    `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: turnInput({ source, text: "hello" }) }] } })}\n`;
  await writeFile(path, said("operator") + said("schedule"));
  expect(await new Readings().outside(path)).toBe(false);
  await writeFile(path, said("operator") + said("nanobot") + said("operator"));
  expect(await new Readings().outside(path)).toBe(true);
  // What the node itself says of NanoBots is no NanoBot's words.
  const list = `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "u1", content: markData("none yet", "devpit:nanobot_list") }] } })}\n`;
  await writeFile(path, said("operator") + list);
  expect(await new Readings().outside(path)).toBe(false);
});

test("a mark that could not be written is written with the next", async () => {
  const path = join(home.home, "marks.json");
  const all = new OutsideMarks(path);
  const full = spyOn(files, "writePrivateFile").mockRejectedValueOnce(new Error("ENOSPC"));
  await expect(all.mark(["one"])).rejects.toThrow("ENOSPC");
  full.mockRestore();
  expect(await all.of("one")).toBe(true);
  await all.mark(["one"]);
  expect(await new OutsideMarks(path).of("one")).toBe(true);
});
