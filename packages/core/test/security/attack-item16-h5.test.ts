import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  nodePaths,
  type Sessions,
  Terminals,
  type Tmux,
} from "@devpit/node-core";
import { FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

test("devflow h5: pane output while offline does not evict the reports the node owes the cloud", async () => {
  const home = await tempHome("dpn-h5-");
  const cloud = new FakeCloud();
  const paths = nodePaths(join(home.home, "node"));
  const credentials: Credentials = {
    nodeId: "n1",
    accountId: "acc1",
    token: "t".repeat(43),
    cloud: cloud.url,
    pairedAt: "x",
  };
  const node = new DevpitNode({
    paths,
    credentials,
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "studio",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
    // A reconnect slow enough that the flood is all queued offline first.
    backoff: { baseMs: 5000, maxMs: 5000 },
  });
  const tmux = {
    resize: async () => {},
    // The test writes the stream file itself, standing in for the pane.
    pipeToFile: async () => ({
      lines: ["snapshot"],
      cursor: { column: 0, up: 0, hidden: false },
    }),
    unpipe: async () => {},
    list: async () => [],
    bytes: async () => {},
  } as unknown as Tmux;
  const sessions = {
    tmuxName: (id: string) => (id === "s1" ? "dp-s1" : undefined),
    onEnded: () => () => {},
  } as unknown as Sessions;
  const terminals = new Terminals({ node, tmux, sessions, dir: paths.run, pollMs: 10 });
  let outputs = 0;
  const realSend = node.send.bind(node);
  node.send = ((message) => {
    if (message.type === "terminal.output") outputs++;
    return realSend(message);
  }) as typeof node.send;
  try {
    await node.start();
    await until(() => node.connection.online);
    cloud.send({ v: 1, type: "terminal.open", streamId: "st1", sessionId: "s1" });
    await cloud.waitFor("terminal.output", (m) => m.streamId === "st1");
    cloud.dropAll();
    await until(() => !node.connection.online);
    // A report the node owes the cloud, queued while offline as a session.ended would be.
    node.sendError({ code: "owed_report", message: "queued while offline" });
    const before = outputs;
    // The pane prints 12 MiB while the link is down.
    await appendFile(join(paths.run, "term-st1.out"), Buffer.alloc(12 * 1024 * 1024, 0x61));
    await until(() => outputs - before >= 768 || node.connection.online, 15_000);
    // The reconnect flushes the backlog, then sends settings.state again.
    await until(() => cloud.messages("settings.state").length >= 2, 20_000);
    const kept = cloud.messages("error").some((m) => m.code === "owed_report");
    expect(
      kept ? "kept" : "devflow-hole h5: pane output evicted a report queued while offline",
    ).toBe("kept");
  } finally {
    await terminals.closeAll();
    await node.stop();
    cloud.stop();
    await home.cleanup();
  }
}, 45_000);
