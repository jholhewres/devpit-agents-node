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

const stored = z.array(z.object({ id: entityId, end: ending.optional() }));

/**
 * The turns whose message a CLI was given, so that none runs twice: it may
 * have acted already, and the cloud not know. Kept on disk (0600), with how
 * each ended and never what was said.
 */
export class RanTurns {
  private readonly turns = new Map<string, Ending | undefined>();
  /** Writes one at a time, each with all that is known by then. */
  private queue: Promise<void> = Promise.resolve();

  /** Without a `path`, only as long as this process lives. */
  constructor(
    private readonly path?: string,
    private readonly log: Logger = silentLogger,
  ) {}

  async load(): Promise<void> {
    if (!this.path) return;
    const read = stored.safeParse(
      await readJson(this.path).catch((error: Error) => {
        this.log.warn("could not read the turns that ran", { error: error.message });
      }),
    );
    for (const { id, end } of read.data ?? []) this.turns.set(id, end);
  }

  /** How a turn that ran here ended; undefined for one that did not run. */
  get(turnId: string): { end?: Ending } | undefined {
    if (!this.turns.has(turnId)) return undefined;
    const end = this.turns.get(turnId);
    return end ? { end } : {};
  }

  /** Settles once it is on disk: only then may the CLI be given the message. */
  began(turnId: string): Promise<void> {
    if (this.turns.has(turnId)) return Promise.resolve();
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

  private save(): Promise<void> {
    const { path } = this;
    if (!path) return this.queue;
    this.queue = this.queue.then(async () => {
      const turns = [...this.turns].map(([id, end]) => ({ id, ...(end ? { end } : {}) }));
      // What is kept in memory still holds while this process lives.
      await writePrivateFile(path, `${JSON.stringify(turns)}\n`).catch((error: Error) => {
        this.log.warn("could not keep the turns that ran", { error: error.message });
      });
    });
    return this.queue;
  }
}
