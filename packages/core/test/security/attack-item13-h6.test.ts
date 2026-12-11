import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryBackend, Memory, type ProcessIdentity } from "@devpit/node-core";
import type { MemoryCategory } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

/** Counts the memories that reach the store. */
class Counting extends InMemoryBackend {
  saves = 0;
  override async save(dir: string, content: string, category: MemoryCategory): Promise<string> {
    this.saves++;
    return super.save(dir, content, category);
  }
}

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

test("concurrent saves keep every memory's owner in the index on disk", async () => {
  const dir = join(home.home, "memory");
  const backend = new Counting();
  const memory = new Memory({ backend, dir });
  await memory.search(assistant, "load the index");
  const results = await Promise.allSettled(
    Array.from({ length: 30 }, (_, i) => memory.save(assistant, "agent", `note ${i}`, "fact")),
  );
  const failed = results.filter((r) => r.status === "rejected").length;
  const onDisk = Object.keys(JSON.parse(await readFile(join(dir, "index.json"), "utf8"))).length;
  expect(
    failed === 0 && onDisk === backend.saves,
    "devflow-hole item13-h6: concurrent saves dropped owners from the index",
  ).toBe(true);
});
