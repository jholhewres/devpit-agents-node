import { type Limits, limits } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import { ceilingOf, computer } from "./resources.ts";

export type Ceiling = Required<Limits>;

const stored = limits.partial();
const object = z.record(z.string(), z.unknown());
const LIMITS = Object.keys(limits.shape) as (keyof Ceiling)[];
/** What one the node cannot read counts as. */
const LOWEST = 1;

/**
 * The most this computer runs at once: worked out from it, or set by its
 * operator (`devpit-node config set limits.…`). The web may choose less, never
 * more, so a cloud that was broken into cannot make it run 64 CLIs.
 */
export class Ceilings {
  private told = "";

  constructor(
    private readonly path: string,
    private readonly own: Ceiling = ceilingOf(computer()),
    private readonly log: Logger = silentLogger,
  ) {}

  /** A limit that was set and cannot be read is the lowest, never the computer's own. */
  async get(): Promise<Ceiling> {
    const { set, unread } = await this.read();
    const told = unread.join(", ");
    if (told && told !== this.told)
      this.log.warn("limits set on this computer cannot be read: the lowest count", {
        path: this.path,
        limits: told,
      });
    this.told = told;
    return { ...this.own, ...set, ...Object.fromEntries(unread.map((l) => [l, LOWEST])) };
  }

  private async read(): Promise<{ set: Partial<Ceiling>; unread: (keyof Ceiling)[] }> {
    const data = await readJson(this.path).catch(() => null);
    if (data === undefined) return { set: {}, unread: [] };
    const whole = object.safeParse(data);
    if (!whole.success) return { set: {}, unread: LIMITS };
    const set: Partial<Ceiling> = {};
    const unread: (keyof Ceiling)[] = [];
    for (const limit of LIMITS) {
      const value = stored.shape[limit].safeParse(whole.data[limit]);
      if (!value.success) unread.push(limit);
      else if (value.data !== undefined) set[limit] = value.data;
    }
    return { set, unread };
  }

  /** Sets one; undefined goes back to the computer's own. */
  async set(limit: keyof Ceiling, value: number | undefined): Promise<void> {
    // One that could not be read stays the lowest until it is set again.
    const { set, unread } = await this.read();
    const lowest = Object.fromEntries(unread.map((l) => [l, LOWEST]));
    const next = stored.parse({ ...set, ...lowest, [limit]: value });
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
  }
}
