import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryBackend, Memory, type ProcessIdentity } from "@devpit/node-core";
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
const session: ProcessIdentity = {
  category: "session",
  accountId: "acc1",
  sessionId: "s1",
  taskId: "t1",
  projectId: "projF",
  companyId: "acme",
};

test("one process filling a shared task scope does not lock the others out of it", async () => {
  const dir = join(home.home, "memory");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The session's earlier saves in task t1: one slot left under the per-scope cap (5 000).
  const index: Record<string, string> = {};
  for (let i = 0; i < 4999; i++) index[`s${i}`] = "task:t1";
  await writeFile(join(dir, "index.json"), JSON.stringify(index), { mode: 0o600 });
  const memory = new Memory({ backend: new InMemoryBackend(), dir, gitScopes: false });
  expect((await memory.save(session, "task", "loop note", "event")).ok).toBe(true);
  const own = await memory.save(assistant, "task", "The operator approved the plan", "decision");
  expect(
    own.ok,
    "devflow-hole item13-b4: a session filled the shared task scope for the assistant",
  ).toBe(true);
});
