import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { type ActionAsk, actionAsk, actionFault, entityId, instant } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

const ending = z.object({
  state: z.enum(["done", "unchecked", "declined", "failed"]),
  fault: actionFault.optional(),
  at: instant,
});
export type ActionEnding = z.infer<typeof ending>;
const ENDED = ".ended.json";
/** More than a person would ever have waiting: past it none is taken. */
export const MAX_ACTIONS = 50;

/**
 * What the cloud asked the person to do here, and how each ended (0600): the node writes the
 * first, its page, a process of its own, the second. No value is ever in them.
 */
export class ActionStore {
  constructor(readonly dir: string) {}

  private at(id: string, end = ".json"): string {
    return join(this.dir, `${entityId.parse(id)}${end}`);
  }

  async ids(): Promise<string[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    return names
      .filter((name) => name.endsWith(".json") && !name.endsWith(ENDED))
      .map((name) => name.slice(0, -5))
      .filter((id) => entityId.safeParse(id).success);
  }

  async get(id: string): Promise<ActionAsk | undefined> {
    const read = actionAsk.safeParse(await readJson(this.at(id)).catch(() => undefined));
    return read.success ? read.data : undefined;
  }

  async ending(id: string): Promise<ActionEnding | undefined> {
    const read = ending.safeParse(await readJson(this.at(id, ENDED)).catch(() => undefined));
    return read.success ? read.data : undefined;
  }

  /** Keeps an action as it first came: what the person reads never changes under them. */
  async keep(ask: ActionAsk): Promise<boolean> {
    if (await this.get(ask.actionId)) return true;
    if ((await this.ids()).length >= MAX_ACTIONS) return false;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const { id: _, re: __, ...kept } = ask;
    await writePrivateFile(this.at(ask.actionId), `${JSON.stringify(kept)}\n`);
    return true;
  }

  /** The first ending is the one that counts. */
  async end(id: string, how: Omit<ActionEnding, "at">): Promise<void> {
    if (await this.ending(id)) return;
    const said = ending.parse({ ...how, at: new Date().toISOString() });
    await writePrivateFile(this.at(id, ENDED), `${JSON.stringify(said)}\n`);
  }

  async drop(id: string): Promise<void> {
    await rm(this.at(id), { force: true });
    await rm(this.at(id, ENDED), { force: true });
  }

  /** Those the person can still do, the oldest first. */
  async waiting(now = Date.now()): Promise<ActionAsk[]> {
    const all = await Promise.all(
      (await this.ids()).map(async (id) => {
        const ask = (await this.ending(id)) ? undefined : await this.get(id);
        const came = ask && (await stat(this.at(id)).catch(() => undefined))?.mtimeMs;
        return ask && came !== undefined ? { ask, came } : undefined;
      }),
    );
    return (
      all
        .filter((one) => one !== undefined)
        .filter(({ ask }) => Date.parse(ask.expiresAt) > now)
        // As they came: a new one moves no other under the person's hand.
        .sort((a, b) => a.came - b.came || a.ask.actionId.localeCompare(b.ask.actionId))
        .map(({ ask }) => ask)
    );
  }
}
