import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Supervisor,
  Turns,
} from "@devpit/node-core";
import { FakeCloud, until } from "./fake-cloud.ts";
import { FakeEngine } from "./fake-engine.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
const open: (() => Promise<void>)[] = [];
beforeEach(async () => {
  home = await tempHome();
});
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  await home.cleanup();
});

/** A computer paired with an account; `folder` is the node's own, kept when it pairs again. */
async function paired(accountId: string, folder: string) {
  const cloud = new FakeCloud();
  const engine = new FakeEngine();
  const paths = nodePaths(join(home.home, folder));
  const node = new DevpitNode({
    paths,
    credentials: {
      nodeId: `n-${accountId}`,
      accountId,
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
  const mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
  mcp.start();
  const turns = new Turns({
    node,
    mcp,
    claudeBin: () => undefined,
    supervisor: new Supervisor({ limit: () => 2, graceMs: 500 }),
    secrets: new SecretStore(paths.secrets),
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    runDir: join(paths.run, "agents"),
    accountId,
    nodeId: `n-${accountId}`,
    engines: [engine],
  });
  await node.start();
  await until(() => node.connection.online);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await turns.stopAll();
    mcp.stop();
    await node.stop();
    cloud.stop();
  };
  open.push(close);

  const data = Buffer.from(`only of ${accountId}`);
  const send = (text = data) =>
    cloud.send({
      v: 1,
      type: "turn.file",
      turnId: "t1",
      fileId: "doc1",
      part: 0,
      data: text.toString("base64"),
    });
  const start = (bytes = data.length) => {
    const ref = { fileId: "doc1", name: "a.txt", mediaType: "text/plain" as const };
    cloud.send({
      v: 1,
      type: "turn.start",
      turnId: "t1",
      agent: { id: "a1", type: "normal", name: "A", prompt: "p", cli: "codex" },
      input: { source: "operator", text: "read it", files: [{ ...ref, bytes, parts: 1 }] },
      mcp: { servers: [], loadCliServers: false },
    });
    return cloud.waitFor("turn.done", (m) => m.turnId === "t1");
  };
  /** Once what was sent before was taken in. */
  const held = () => (turns as unknown as { files: { held: number } }).files.held;
  const settled = () => until(() => held() > 0);
  return { engine, send, start, held, settled, close, bytes: data.length };
}

test("a document of one account never reaches another's turn, whatever ids they share", async () => {
  const [one, two] = [await paired("acc1", "one"), await paired("acc2", "two")];
  one.send();
  await one.settled();
  // The same ids and size, and nothing sent there.
  expect((await two.start(one.bytes)).error?.code).toBe("file_missing");
  expect(two.engine.told).toEqual([]);
  expect((await one.start()).status).toBe("ok");
  expect(one.engine.told.join()).toContain("only of acc1");
});

test("a computer paired again, with another account, has no waiting document of the one before", async () => {
  const before = await paired("acc1", "same");
  before.send();
  await before.settled();
  await before.close();
  expect(before.held()).toBe(0);
  const after = await paired("acc2", "same");
  expect((await after.start(before.bytes)).error?.code).toBe("file_missing");
  expect(after.engine.told).toEqual([]);
});
