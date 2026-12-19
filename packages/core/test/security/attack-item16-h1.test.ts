import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { type DevpitNode, type Sessions, Terminals, type Tmux } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

type Message = { type: string } & Record<string, unknown>;
type Handler = (message: Message) => unknown;

let cleanup: () => Promise<void> = async () => {};
afterEach(async () => {
  await cleanup();
  cleanup = async () => {};
});

test("devflow h1: a flood of terminal.close behind a stuck tmux call stays within the backlog cap", async () => {
  const home = await tempHome("dpn-h1-");
  const handlers = new Map<string, Handler>();
  const node = {
    on: (type: string, handler: Handler) => {
      handlers.set(type, handler);
    },
    send: () => true,
    noteTerminalInput: () => {},
    sendError: () => {},
  } as unknown as DevpitNode;
  let release: () => void = () => {};
  const stuck = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tmux = {
    resize: async () => {},
    pipeToFile: async () => ({
      lines: ["snapshot"],
      cursor: { column: 0, up: 0, hidden: false },
    }),
    unpipe: async () => {},
    list: async () => [],
    // send-keys against a tmux server that does not answer: held until its timeout.
    bytes: () => stuck,
  } as unknown as Tmux;
  const sessions = {
    tmuxName: (id: string) => (id === "s1" ? "dp-s1" : undefined),
    onEnded: () => () => {},
  } as unknown as Sessions;
  const terminals = new Terminals({
    node,
    tmux,
    sessions,
    dir: join(home.home, "run"),
    pollMs: 60_000,
    input: { allowed: async () => true },
  });
  cleanup = async () => {
    release();
    await terminals.closeAll();
    await home.cleanup();
  };
  const deliver = (message: Message) => handlers.get(message.type)?.(message);
  await deliver({ v: 1, type: "terminal.open", streamId: "st1", sessionId: "s1" });
  // One keystroke whose tmux call hangs holds the queue...
  void deliver({
    v: 1,
    type: "terminal.input",
    streamId: "st1",
    data: Buffer.from("a").toString("base64"),
  });
  // ...while the cloud sends closes, one message each, for streams that do not exist.
  const flood: unknown[] = [];
  for (let i = 0; i < 5000; i++)
    flood.push(deliver({ v: 1, type: "terminal.close", streamId: `x${i}` }));
  const queued = (terminals as unknown as { queued: number }).queued;
  expect(
    queued <= 256 ? "bounded" : "devflow-hole h1: terminal.close flood queued past the 256 cap",
  ).toBe("bounded");
  release();
  await Promise.allSettled(flood);
});
