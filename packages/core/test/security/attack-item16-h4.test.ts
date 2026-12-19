import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type DevpitNode,
  type Logger,
  type Sessions,
  Terminals,
  type Tmux,
} from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

type Message = { type: string } & Record<string, unknown>;
type Handler = (message: Message) => unknown;

let cleanup: () => Promise<void> = async () => {};
afterEach(async () => {
  await cleanup();
  cleanup = async () => {};
});

test("devflow h4: keystrokes refused past the backlog leave a record on the node", async () => {
  const home = await tempHome("dpn-h4-");
  const handlers = new Map<string, Handler>();
  const errors: string[] = [];
  const node = {
    on: (type: string, handler: Handler) => {
      handlers.set(type, handler);
    },
    send: () => true,
    noteTerminalInput: () => {},
    sendError: (error: { code: string }) => {
      errors.push(error.code);
    },
  } as unknown as DevpitNode;
  const logs: string[] = [];
  const logger: Logger = {
    debug: () => {},
    info: (message) => {
      logs.push(message);
    },
    warn: (message) => {
      logs.push(message);
    },
    error: (message) => {
      logs.push(message);
    },
  };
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
    logger,
    input: { allowed: async () => true },
  });
  cleanup = async () => {
    release();
    await terminals.closeAll();
    await home.cleanup();
  };
  const deliver = (message: Message) => handlers.get(message.type)?.(message);
  const key = (k: string) => ({
    v: 1,
    type: "terminal.input",
    streamId: "st1",
    data: Buffer.from(k).toString("base64"),
  });
  await deliver({ v: 1, type: "terminal.open", streamId: "st1", sessionId: "s1" });
  // The first keystroke logs that the web is typing, then hangs in tmux and holds the queue.
  void deliver(key("a"));
  for (let i = 0; i < 200 && !logs.some((l) => l.includes("typing")); i++) await Bun.sleep(5);
  const before = logs.length;
  const burst: unknown[] = [];
  for (let i = 0; i < 300; i++) burst.push(deliver(key("b")));
  expect(errors.filter((code) => code === "input_backlog").length).toBeGreaterThan(0);
  expect(
    logs.length > before
      ? "recorded"
      : "devflow-hole h4: input_backlog refusals left no record on the node",
  ).toBe("recorded");
  release();
  await Promise.allSettled(burst);
});
