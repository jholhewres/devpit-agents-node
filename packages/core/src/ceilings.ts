import { type Limits, limits } from "@devpit/protocol";
import { readJson, writePrivateFile } from "./files.ts";
import { ceilingOf, computer } from "./resources.ts";

export type Ceiling = Required<Limits>;

const stored = limits.partial();

/**
 * The most this computer runs at once: worked out from it, or set by its
 * operator (`devpit-node config set limits.…`). The web may choose less, never
 * more, so a cloud that was broken into cannot make it run 64 CLIs.
 */
export class Ceilings {
  constructor(
    private readonly path: string,
    private readonly own: Ceiling = ceilingOf(computer()),
  ) {}

  /** A file the node cannot read is as none: the computer's own. */
  async get(): Promise<Ceiling> {
    const set = stored.safeParse((await readJson(this.path).catch(() => undefined)) ?? {});
    return { ...this.own, ...(set.success ? set.data : {}) };
  }

  /** Sets one; undefined goes back to the computer's own. */
  async set(limit: keyof Ceiling, value: number | undefined): Promise<void> {
    const before = stored.parse((await readJson(this.path)) ?? {});
    const next = stored.parse({ ...before, [limit]: value });
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
  }
}
