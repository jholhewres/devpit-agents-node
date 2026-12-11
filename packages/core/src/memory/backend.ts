import type { MemoryCategory } from "@devpit/protocol";

export type MemoryHit = { id: string; category: string; content: string; score?: number };

/** Where memories live; one folder per scope keys them (Anchored keys projects by cwd). */
export interface MemoryBackend {
  save(scopeDir: string, content: string, category: MemoryCategory): Promise<string>;
  search(
    scopeDir: string,
    query: string,
    limit: number,
    category?: MemoryCategory,
  ): Promise<MemoryHit[]>;
  update(id: string, change: { content?: string; category?: MemoryCategory }): Promise<void>;
  forget(id: string): Promise<void>;
  close(): void;
}

/** A backend kept in memory, for tests and for nodes without Anchored. */
export class InMemoryBackend implements MemoryBackend {
  private items = new Map<
    string,
    { scopeDir: string; content: string; category: string; at: number }
  >();
  private next = 0;

  async save(scopeDir: string, content: string, category: MemoryCategory): Promise<string> {
    // Unique across restarts: the node's index outlives an in-process store.
    const id = `m${crypto.randomUUID().replace(/-/g, "")}`;
    this.next++;
    this.items.set(id, { scopeDir, content, category, at: this.next });
    return id;
  }

  async search(
    scopeDir: string,
    query: string,
    limit: number,
    category?: MemoryCategory,
  ): Promise<MemoryHit[]> {
    const words = query.toLowerCase().split(/\W+/).filter(Boolean);
    return [...this.items.entries()]
      .filter(([, m]) => m.scopeDir === scopeDir && (!category || m.category === category))
      .map(([id, m]) => ({
        id,
        category: m.category,
        content: m.content,
        score: words.filter((w) => m.content.toLowerCase().includes(w)).length + m.at / 1e6,
      }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit);
  }

  async update(id: string, change: { content?: string; category?: MemoryCategory }): Promise<void> {
    const item = this.items.get(id);
    if (!item) throw new Error("not found");
    if (change.content) item.content = change.content;
    if (change.category) item.category = change.category;
  }

  async forget(id: string): Promise<void> {
    this.items.delete(id);
  }

  close(): void {}
}
