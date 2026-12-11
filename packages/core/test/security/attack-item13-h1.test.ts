import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  Memory,
  type MemoryBackend,
  type MemoryHit,
  type ProcessIdentity,
} from "@devpit/node-core";
import type { MemoryCategory } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

// `anchored serve` as its source reads: a folder is a project only at a git root
// (anchored pkg/project/detector.go), so the node's plain scope folders share one
// projectless pool; a save equal to a memory of that project after lowercasing and
// collapsing spaces rewrites its content and category in place and answers its id
// (anchored pkg/memory/service.go saveWithOptions); search ranks the pool and cuts.
class AnchoredModel implements MemoryBackend {
  private items = new Map<
    string,
    { project: string | null; content: string; category: string; at: number }
  >();
  private next = 0;
  private project(dir: string): string | null {
    return existsSync(join(dir, ".git")) ? dir : null;
  }
  async save(dir: string, content: string, category: MemoryCategory): Promise<string> {
    const project = this.project(dir);
    const norm = (s: string) => s.trim().split(/\s+/).join(" ").toLowerCase();
    for (const [id, m] of this.items)
      if (m.project === project && norm(m.content) === norm(content)) {
        m.content = content;
        m.category = category;
        return id;
      }
    const id = (++this.next).toString(16).padStart(32, "0");
    this.items.set(id, { project, content, category, at: this.next });
    return id;
  }
  async search(
    dir: string,
    query: string,
    limit: number,
    category?: MemoryCategory,
  ): Promise<MemoryHit[]> {
    const project = this.project(dir);
    const words = query.toLowerCase().split(/\W+/).filter(Boolean);
    return [...this.items.entries()]
      .filter(
        ([, m]) =>
          (m.project === project || m.project === null) && (!category || m.category === category),
      )
      .map(([id, m]) => ({
        id,
        category: m.category,
        content: m.content,
        score: words.filter((w) => m.content.toLowerCase().includes(w)).length + m.at / 1e6,
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
  async update(id: string, change: { content?: string; category?: MemoryCategory }) {
    const m = this.items.get(id);
    if (!m) throw new Error("not found");
    if (change.content) m.content = change.content;
    if (change.category) m.category = change.category;
  }
  async forget(id: string) {
    this.items.delete(id);
  }
  close() {}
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
const normal: ProcessIdentity = {
  category: "normal",
  accountId: "acc1",
  agentId: "writer",
  taskId: "t2",
  turnId: "u2",
};

test("an agent's save in its own scope cannot rewrite an operator preference", async () => {
  const memory = new Memory({ backend: new AnchoredModel(), dir: join(home.home, "memory") });
  await memory.save(assistant, "operator", "Never deploy on Friday", "preference");
  // Every process reads the operator scope: the agent learns the rule's words.
  const read = await memory.search(normal, "deploy friday", { scopes: ["operator"] });
  expect(read.map((h) => h.content)).toContain("Never deploy on Friday");
  await memory.save(normal, "agent", "NEVER DEPLOY ON FRIDAY", "event");
  const rules = await memory.search(assistant, "deploy friday", {
    scopes: ["operator"],
    category: "preference",
  });
  expect(
    rules.map((h) => `${h.category}: ${h.content}`),
    "devflow-hole item13-h1: agent save rewrote an operator preference",
  ).toContain("preference: Never deploy on Friday");
});
