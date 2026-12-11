import { afterEach, beforeEach, expect, test } from "bun:test";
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

test("notes in a shared task scope cannot push the operator's standing rule out of a turn's context", async () => {
  const memory = new Memory({
    backend: new InMemoryBackend(),
    dir: join(home.home, "memory"),
    gitScopes: false,
  });
  await memory.save(assistant, "operator", "Standing rule: never deploy on Friday", "decision");
  // A session of the same task fills the shared task scope with look-alikes of the turn's input.
  for (let i = 0; i < 25; i++)
    await memory.save(session, "task", `plan the friday deploy release step ${i}`, "plan");
  const context =
    (await memory.context(
      { ...assistant, turnId: "u9" },
      "plan the friday deploy release",
      undefined,
      false,
    )) ?? "";
  expect(context).toContain("plan the friday deploy release");
  expect(
    context.includes("never deploy on Friday"),
    "devflow-hole item13-b3: task notes crowded the operator rule out of the turn context",
  ).toBe(true);
});
