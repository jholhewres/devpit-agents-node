import type { TurnMeasured } from "@devpit/protocol";
import type { StreamItem } from "./claude/stream.ts";
import type { Logger } from "./logger.ts";

type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number };

/**
 * Where the time and the context of one turn or NanoBot's run went, written to
 * the log when it ends. Numbers alone: never a text, a path or a name.
 */
export class Timing {
  private readonly asked: number;
  private placedAt: number | undefined;
  private spawnedAt: number | undefined;
  private initAt: number | undefined;
  private textAt: number | undefined;
  private compactMs: number | undefined;
  private compacted: TurnMeasured["compacted"];
  private readonly tokens: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  private readonly calls = new Map<string, number>();

  constructor(private readonly now: () => number = () => performance.now()) {
    this.asked = now();
  }

  /** It has its place: what came before was the queue. */
  placed(): void {
    this.placedAt = this.now();
  }

  /** Its conversation was compacted before its CLI started, or that was tried. */
  compacting(ms: number, why: TurnMeasured["compacted"]): void {
    this.compactMs = Math.round(ms);
    this.compacted = why;
  }

  /** A CLI starts; with another start the openings are those of the newest. */
  spawning(): void {
    this.spawnedAt = this.now();
    this.initAt = undefined;
    this.textAt = undefined;
  }

  hear(item: StreamItem): void {
    if (item.kind === "setup") this.initAt ??= this.now();
    else if (item.kind === "event" && /^text(_delta)?$/.test(item.event.kind))
      this.textAt ??= this.now();
    else if (item.kind === "spent" && item.context) this.calls.set(item.id, item.context);
    else if (item.kind === "result" && item.result.tokens)
      for (const name of Object.keys(this.tokens) as (keyof Tokens)[])
        this.tokens[name] += item.result.tokens[name];
  }

  /** All of it until now; nothing for what never had a place. */
  measured(): (TurnMeasured & { inputTokens: number; outputTokens: number }) | undefined {
    if (this.placedAt === undefined) return undefined;
    const contexts = [...this.calls.values()];
    const between = (from: number | undefined, to: number | undefined) =>
      from === undefined || to === undefined ? undefined : Math.round(to - from);
    const { compactMs, compacted } = this;
    const all = {
      queueMs: between(this.asked, this.placedAt),
      prepareMs: between(this.placedAt, this.spawnedAt),
      compactMs,
      compacted,
      openMs: between(this.spawnedAt, this.initAt),
      firstTextMs: between(this.initAt, this.textAt),
      totalMs: Math.round(this.now() - this.asked),
      inputTokens: this.tokens.input,
      cacheReadTokens: this.tokens.cacheRead,
      cacheWriteTokens: this.tokens.cacheWrite,
      outputTokens: this.tokens.output,
      modelCalls: contexts.length,
      // What the model was given at its first call and at its last.
      contextFirst: contexts[0],
      contextLast: contexts.at(-1),
    };
    return Object.fromEntries(
      Object.entries(all).filter(([, value]) => value !== undefined),
    ) as typeof all;
  }

  /** The same as one line of the log. */
  tell(log: Logger, what: Record<string, string>): void {
    const measured = this.measured();
    if (measured) log.info("measured", { ...what, ...measured });
  }
}
