import type { TurnDone } from "@devpit/protocol";

/** The most ends kept, and the most their answers may weigh, in characters. */
const KEPT = 100;
const KEPT_CHARS = 8 * 1024 * 1024;

type End = { done: TurnDone; at: number; saidAt: number; size: number };

/** How the last turns ended, in memory and for a while only. */
export class KeptEnds {
  private readonly ends = new Map<string, End>();
  private chars = 0;

  constructor(
    private readonly forMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  add(done: TurnDone): void {
    this.drop(done.turnId);
    const size = JSON.stringify(done).length;
    this.ends.set(done.turnId, { done, at: this.now(), saidAt: this.now(), size });
    this.chars += size;
    this.tidy();
  }

  /** To say now, when its turn is asked for again. */
  repeat(turnId: string): TurnDone | undefined {
    this.tidy();
    const end = this.ends.get(turnId);
    if (end) end.saidAt = this.now();
    return end?.done;
  }

  /** Those last said at `since` or later, whose end the cloud may not have heard. */
  unsure(since: number): string[] {
    this.tidy();
    return [...this.ends].filter(([, end]) => end.saidAt >= since).map(([turnId]) => turnId);
  }

  /** To say now, again. */
  again(since: number): TurnDone[] {
    return this.unsure(since).flatMap((turnId) => {
      const done = this.repeat(turnId);
      return done ? [done] : [];
    });
  }

  clear(): void {
    this.ends.clear();
    this.chars = 0;
  }

  private drop(turnId: string): void {
    this.chars -= this.ends.get(turnId)?.size ?? 0;
    this.ends.delete(turnId);
  }

  /** The oldest go first: those past their time, then those past the room there is. */
  private tidy(): void {
    const since = this.now() - this.forMs;
    for (const [turnId, { at }] of this.ends) {
      if (at > since && this.ends.size <= KEPT && this.chars <= KEPT_CHARS) break;
      this.drop(turnId);
    }
  }
}
