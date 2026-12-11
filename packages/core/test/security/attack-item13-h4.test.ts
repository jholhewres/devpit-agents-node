import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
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

const normal: ProcessIdentity = {
  category: "normal",
  accountId: "acc1",
  agentId: "writer",
  taskId: "t2",
  turnId: "u2",
};

test("concurrent saves cannot go past a scope's cap", async () => {
  const dir = join(home.home, "memory");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // One slot left under MAX_PER_SCOPE (5 000).
  const index: Record<string, string> = {};
  for (let i = 0; i < 4999; i++) index[`x${i}`] = "agent:writer";
  await writeFile(join(dir, "index.json"), JSON.stringify(index), { mode: 0o600 });
  const backend = new Counting();
  const memory = new Memory({ backend, dir });
  await memory.search(normal, "load the index");
  await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) => memory.save(normal, "agent", `note ${i}`, "fact")),
  );
  expect(
    backend.saves,
    "devflow-hole item13-h4: concurrent saves went past the per-scope cap",
  ).toBeLessThanOrEqual(1);
});
