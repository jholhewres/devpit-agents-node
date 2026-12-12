import type { Time } from "@devpit/node-core";

/** A time moved by hand: what was due on the way runs, in order, at its own date. */
export class FakeTime implements Time {
  private at: number;
  private waits = new Set<{ at: number; run: () => void }>();

  constructor(start = 1_000_000) {
    this.at = start;
  }

  now(): number {
    return this.at;
  }

  wait(ms: number, run: () => void): () => void {
    const entry = { at: this.at + ms, run };
    this.waits.add(entry);
    return () => this.waits.delete(entry);
  }

  /** How many timers are set. */
  get waiting(): number {
    return this.waits.size;
  }

  advance(ms: number): void {
    const end = this.at + ms;
    for (;;) {
      const next = [...this.waits].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      this.waits.delete(next);
      this.at = Math.max(this.at, next.at);
      next.run();
    }
    this.at = end;
  }
}
