import type { ExecResult } from "./exec.ts";

/** Who asks, the most pressing first: ending something, typing, the node's own reads, the cloud's. */
const ORDER = ["end", "type", "node", "cloud"] as const;
export type Asker = (typeof ORDER)[number];

/** What asks a program that does not answer gets, at once. */
const SILENCE: ExecResult = { code: -1, stdout: "", stderr: "not answering", timedOut: true };
/** One that did not answer is tried again after this long, by the next question. */
const RETRY_MS = 5000;

type Question = { rank: number; run: () => Promise<ExecResult>; tell: (r: ExecResult) => void };

/**
 * One question to a program at a time (docs/runtime.md). After one that got no
 * answer the rest fail at once, so a program that hangs never piles up
 * questions, nor holds what asks for longer than one of them.
 */
export class Lane {
  private readonly waiting: Question[] = [];
  private asking = false;
  /** When it may be asked again; set only while it does not answer. */
  private retryAt: number | undefined;

  constructor(
    /** Told when it stops answering and when it answers again. */
    private readonly onSilence: (silent: boolean) => void = () => {},
    private readonly now: () => number = () => performance.now(),
  ) {}

  get silent(): boolean {
    return this.retryAt !== undefined;
  }

  /** Asks when its turn comes; `run` must settle by itself, with `timedOut` for no answer. */
  ask(asker: Asker, run: () => Promise<ExecResult>): Promise<ExecResult> {
    if (this.retryAt !== undefined && (this.asking || this.now() < this.retryAt))
      return Promise.resolve(SILENCE);
    const { promise, resolve } = Promise.withResolvers<ExecResult>();
    this.waiting.push({ rank: ORDER.indexOf(asker), run, tell: resolve });
    if (!this.asking) void this.work();
    return promise;
  }

  private async work(): Promise<void> {
    this.asking = true;
    while (this.waiting.length) {
      const next = this.waiting.reduce((a, b) => (b.rank < a.rank ? b : a));
      this.waiting.splice(this.waiting.indexOf(next), 1);
      const result = await next.run();
      const was = this.silent;
      this.retryAt = result.timedOut ? this.now() + RETRY_MS : undefined;
      next.tell(result);
      if (result.timedOut) for (const other of this.waiting.splice(0)) other.tell(SILENCE);
      if (was !== this.silent) this.onSilence(this.silent);
    }
    this.asking = false;
  }
}
