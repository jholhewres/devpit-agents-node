import { entityId } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";

/**
 * The most turns kept; the oldest go first. The cloud sends a turn again when a
 * link ends, so one is repeated after at most the few that ran meanwhile.
 */
const KEPT = 500;

/** How a turn ended here; `stopped` when its connection dropped. */
const ending = z.enum(["ok", "error", "cancelled", "stopped"]);
export type Ending = z.infer<typeof ending>;

/** An end of a later version is one that is not known. */
const ranTurn = z.object({ id: entityId, end: ending.optional().catch(undefined) });

/**
 * The turns whose message a CLI was given, so that none runs twice: it may
 * have acted already, and the cloud not know. Kept on disk (0600), with how
 * each ended and never what was said.
 */
export class RanTurns {
  private readonly turns = new Map<string, Ending | undefined>();
  /** Writes one at a time, each with all that is known by then. */
  private queue: Promise<boolean> = Promise.resolve(true);
  private unwritten = false;

  /** Without a `path`, only as long as this process lives. */
  constructor(
    private readonly path?: string,
    private readonly log: Logger = silentLogger,
  ) {}

  /** Whether all that was kept could be read: if not, a turn that ran may not be known. */
  async load(): Promise<boolean> {
    if (!this.path) return true;
    let held: unknown;
    try {
      held = await readJson(this.path);
    } catch (error) {
      this.log.warn("could not read the turns that ran", {
        path: this.path,
        error: (error as Error).message,
      });
      return false;
    }
    if (held === undefined) return true;
    let odd = Array.isArray(held) ? 0 : 1;
    for (const each of Array.isArray(held) ? held : []) {
      const read = ranTurn.safeParse(each);
      if (read.success) this.turns.set(read.data.id, read.data.end);
      else odd++;
    }
    if (odd) this.log.warn("some of the turns that ran could not be read", { odd });
    return odd === 0;
  }

  /** How a turn that ran here ended; undefined for one that did not run. */
  get(turnId: string): { end?: Ending } | undefined {
    if (!this.turns.has(turnId)) return undefined;
    const end = this.turns.get(turnId);
    return end ? { end } : {};
  }

  /** Whether the last write failed: until one works, no new turn is given to a CLI. */
  get failing(): boolean {
    return this.unwritten;
  }

  /** Whether it is on disk now: only then may the CLI be given the message. */
  began(turnId: string): Promise<boolean> {
    if (this.turns.has(turnId)) return Promise.resolve(true);
    this.turns.set(turnId, undefined);
    for (const id of this.turns.keys()) {
      if (this.turns.size <= KEPT) break;
      this.turns.delete(id);
    }
    return this.save();
  }

  ended(turnId: string, end: Ending): void {
    if (!this.turns.has(turnId) || this.turns.get(turnId)) return;
    this.turns.set(turnId, end);
    void this.save();
  }

  /** Its CLI was not given the message after all. */
  forget(turnId: string): void {
    if (this.turns.delete(turnId)) void this.save();
  }

  private save(): Promise<boolean> {
    const { path } = this;
    if (!path) return this.queue;
    this.queue = this.queue.then(async () => {
      const turns = [...this.turns].map(([id, end]) => ({ id, ...(end ? { end } : {}) }));
      try {
        await writePrivateFile(path, `${JSON.stringify(turns)}\n`);
        this.unwritten = false;
      } catch (error) {
        // What is kept in memory still holds while this process lives.
        this.unwritten = true;
        this.log.warn("could not keep the turns that ran", {
          path: this.path,
          error: (error as Error).message,
        });
      }
      return !this.unwritten;
    });
    return this.queue;
  }
}
