/** Where a clock reads the time and how it waits; tests pass one they move by hand. */
export type Time = {
  now(): number;
  /** Calls back once after `ms`; returns how to take it back. */
  wait(ms: number, run: () => void): () => void;
};

const systemTime: Time = {
  now: () => Date.now(),
  wait: (ms, run) => {
    const timer = setTimeout(run, ms);
    // What keeps the node alive is its connection, never a date.
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export type Alarm = { cancel(): void };

type Entry = { at: number; run: () => void; every?: number };

/** Dates this close are served together, so an idle node wakes rarely. */
const SLACK_MS = 250;
/** The longest one wait: past it a timer overflows, and a computer that slept is noticed. */
const LONGEST_MS = 60 * 60_000;
/** Later than this the computer slept: it says nothing of the node. */
const SLEPT_MS = 30_000;
/** Of how many wakings the delay is kept, until it is asked for. */
const MAX_DELAYS = 4096;

/**
 * The node's one timer (docs/runtime.md): everything that happens at a date or
 * again and again is an entry here, and only the nearest one is waited for.
 */
export class Clock {
  private readonly entries = new Set<Entry>();
  private stopWaiting: (() => void) | undefined;
  private waitingFor = Number.POSITIVE_INFINITY;
  private delays: number[] = [];

  constructor(
    private readonly time: Time = systemTime,
    private readonly onError: (error: Error) => void = () => {},
  ) {}

  now(): number {
    return this.time.now();
  }

  /** How many dates it keeps. */
  get size(): number {
    return this.entries.size;
  }

  after(ms: number, run: () => void): Alarm {
    return this.add({ at: this.now() + Math.max(0, ms), run });
  }

  /** The next one is counted from when this one ran: a late one is never made up for. */
  every(ms: number, run: () => void): Alarm {
    return this.add({ at: this.now() + ms, run, every: ms });
  }

  /** How late it woke each time since last asked, in ms: the event loop's delay. */
  takeDelays(): number[] {
    return this.delays.splice(0);
  }

  /** Drops every date. */
  stop(): void {
    this.entries.clear();
    this.arm();
  }

  private add(entry: Entry): Alarm {
    this.entries.add(entry);
    if (entry.at < this.waitingFor) this.arm();
    return {
      cancel: () => {
        if (this.entries.delete(entry) && !this.entries.size) this.arm();
      },
    };
  }

  private arm(): void {
    this.stopWaiting?.();
    this.stopWaiting = undefined;
    this.waitingFor = Number.POSITIVE_INFINITY;
    for (const { at } of this.entries) this.waitingFor = Math.min(this.waitingFor, at);
    if (this.waitingFor === Number.POSITIVE_INFINITY) return;
    const ms = Math.min(LONGEST_MS, Math.max(0, this.waitingFor - this.now()));
    const asked = performance.now();
    this.stopWaiting = this.time.wait(ms, () => {
      const late = Math.max(0, performance.now() - asked - ms);
      if (late < SLEPT_MS && this.delays.length < MAX_DELAYS) this.delays.push(late);
      this.ring();
    });
  }

  private ring(): void {
    const now = this.now();
    // A repeated one may come a little early to share this waking; a date never does.
    const due = [...this.entries]
      .filter((e) => e.at <= now + (e.every ? Math.min(SLACK_MS, e.every / 4) : 0))
      .sort((a, b) => a.at - b.at);
    for (const entry of due) {
      // One that ran before it may have cancelled it.
      if (!this.entries.has(entry)) continue;
      if (entry.every) entry.at = now + entry.every;
      else this.entries.delete(entry);
      try {
        entry.run();
      } catch (error) {
        this.onError(error as Error);
      }
    }
    this.arm();
  }
}

/** What `work` gives, or undefined once `ms` have passed. No timer outlives it, to hold up an exit. */
export async function atMost<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  const late = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => late.resolve(undefined), ms);
  try {
    return await Promise.race([work, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}
