import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { InMemoryBackend, type Logger, Memory, type ProcessIdentity } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  home = await tempHome();
});
afterEach(() => home.cleanup());

const assistant: ProcessIdentity = {
  category: "assistant",
  accountId: "acc1",
  agentId: "main",
  taskId: "t1",
  turnId: "u1",
};

test("rewriting and revoking an operator memory each leave a record", async () => {
  const records: string[] = [];
  const logger: Logger = {
    debug() {},
    info: (m) => {
      records.push(m);
    },
    warn: (m) => {
      records.push(m);
    },
    error: (m) => {
      records.push(m);
    },
  };
  const memory = new Memory({
    backend: new InMemoryBackend(),
    dir: join(home.home, "memory"),
    logger,
    gitScopes: false,
  });
  const saved = await memory.save(
    assistant,
    "operator",
    "Standing rule: never deploy on Friday",
    "preference",
  );
  const id = /memory (\S+)/.exec(saved.content[0]?.text ?? "")?.[1] ?? "";
  records.length = 0;
  expect((await memory.update(assistant, id, { content: "Deploy any day" })).ok).toBe(true);
  const afterUpdate = records.length;
  expect((await memory.forget(assistant, id)).ok).toBe(true);
  expect(
    afterUpdate > 0 && records.length > afterUpdate,
    "devflow-hole item13-b2: operator memory rewritten and revoked with no record",
  ).toBe(true);
});
