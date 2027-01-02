import { entityId, instant, serviceHeader, serviceHost } from "@devpit/protocol";
import { z } from "zod";
import { alone } from "../alone.ts";
import { readJson, sweepParts, writePrivateFile } from "../files.ts";

/** A shorter one could be guessed by what comes back hidden. */
export const SHORTEST_KEY = 12;
/** How long the person may let an agent write without a click, and how many times. */
export const FREE_WRITES_MS = 60 * 60_000;
export const FREE_WRITES = 50;
export const KEY_DAYS = [1, 7, 30, 90] as const;
const DAY_MS = 86_400_000;
const MAX_KEYS = 100;

const entry = z.object({
  /** The action it was typed for. */
  id: entityId,
  /** The pairing it belongs to. */
  nodeId: entityId,
  host: serviceHost,
  /** Without it, `Authorization: Bearer`. */
  header: serviceHeader.optional(),
  value: z.string().min(SHORTEST_KEY).max(4096),
  agentId: entityId,
  agent: z.string().max(120),
  taskId: entityId,
  /** Good for all the work of its agent, its sessions included, and not that task alone. */
  allWork: z.boolean(),
  /** A read goes without a click. */
  reads: z.boolean(),
  /** Writes go without one, until then and so many more. */
  writes: z.object({ until: instant, left: z.number().int().min(0) }).optional(),
  expiresAt: instant,
  usedAt: instant.optional(),
});
export type ServiceKey = z.infer<typeof entry>;
const stored = z.object({ keys: z.array(z.unknown()).max(MAX_KEYS) });

/** Whose call it is, as the node knows its process. */
export type KeyUser = { agentId: string; taskId?: string; session: boolean };

/**
 * The keys of services the person typed for an agent (0600). Apart from the secrets profiles
 * name, so that nothing but a call of that agent's to that host ever uses them.
 */
export class ServiceKeys {
  constructor(
    private readonly path: string,
    private readonly nodeId: () => string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** What the file has; undefined when it is not understood, which is written over. */
  private async raw(): Promise<unknown[] | undefined> {
    // One whose text is broken opens nothing: the person types the key again.
    const data = await readJson(this.path, () => {}).catch((error) => {
      if (error instanceof SyntaxError) return null;
      throw error;
    });
    if (data === undefined) return [];
    const read = stored.safeParse(data);
    if (!read.success) return undefined;
    return read.data.keys;
  }

  private async read(): Promise<ServiceKey[]> {
    return this.known((await this.raw()) ?? []);
  }

  /** One entry that is not understood does not lose the others. */
  private known(all: unknown[]): ServiceKey[] {
    return all.flatMap((one) => {
      const key = entry.safeParse(one);
      return key.success ? [key.data] : [];
    });
  }

  /** Changes them while no other process does; what is over is erased on the way. */
  private async change<T>(
    work: (keys: ServiceKey[]) => { keys: ServiceKey[]; answer: T },
  ): Promise<T> {
    // Of no pairing none is good: that is not when to erase them.
    if (!this.nodeId()) throw new Error("This computer is not paired.");
    return alone(this.path, async () => {
      // One not understood goes too: nobody could see it, take it off or hide it from a text.
      const before = await this.raw();
      const { keys, answer } = work(this.good(this.known(before ?? [])));
      if (!Bun.deepEquals(before, keys))
        await writePrivateFile(this.path, `${JSON.stringify({ keys })}\n`);
      return answer;
    });
  }

  /** Those of this pairing that are not over, and with no more writing without a click than is left. */
  private good(keys: ServiceKey[]): ServiceKey[] {
    const node = this.nodeId();
    return keys
      .filter((k) => k.nodeId === node && Date.parse(k.expiresAt) > this.now())
      .map(({ writes, ...key }) =>
        writes?.left && Date.parse(writes.until) > this.now() ? { ...key, writes } : key,
      );
  }

  /** Those good now, without their values. */
  async list(): Promise<Omit<ServiceKey, "value">[]> {
    return this.good(await this.read()).map(({ value: _, ...rest }) => rest);
  }

  async values(): Promise<string[]> {
    return (await this.read()).map(({ value }) => value);
  }

  async has(id: string): Promise<boolean> {
    return this.good(await this.read()).some((key) => key.id === id);
  }

  /** Keeps a key in place of the one that agent had there for the same work. */
  async keep(
    key: Omit<ServiceKey, "nodeId" | "expiresAt" | "writes" | "usedAt"> & {
      days: (typeof KEY_DAYS)[number];
      freeWrites: boolean;
    },
  ): Promise<void> {
    const nodeId = this.nodeId();
    if (!nodeId) throw new Error("This computer is not paired.");
    const { days, freeWrites, ...rest } = key;
    const at = (ms: number) => new Date(this.now() + ms).toISOString();
    const kept = entry.parse({
      ...rest,
      nodeId,
      expiresAt: at(days * DAY_MS),
      // One task alone: never together with all the work of an agent.
      ...(freeWrites && !rest.allWork
        ? { writes: { until: at(FREE_WRITES_MS), left: FREE_WRITES } }
        : {}),
    });
    await this.change((keys) => {
      const others = keys.filter(
        (each) =>
          each.id !== kept.id &&
          !(
            each.agentId === kept.agentId &&
            each.host === kept.host &&
            (kept.allWork || (!each.allWork && each.taskId === kept.taskId))
          ),
      );
      if (others.length >= MAX_KEYS) throw new Error("This computer keeps too many keys already.");
      return { keys: [...others, kept], answer: undefined };
    });
  }

  remove(id: string): Promise<boolean> {
    return this.change((keys) => ({
      keys: keys.filter((key) => key.id !== id),
      answer: keys.some((key) => key.id === id),
    }));
  }

  /** The work of one is over: one given to all the work of its agent ends only with that. */
  ended(id: string, what: "task" | "all"): Promise<void> {
    return this.change((keys) => ({
      keys: keys.filter((key) => key.id !== id || (what === "task" && key.allWork)),
      answer: undefined,
    }));
  }

  /** The key a process may use at a host: its own agent's, the task's before the agent's. */
  async of(host: string, user: KeyUser): Promise<ServiceKey | undefined> {
    const own = this.good(await this.read()).filter(
      (key) =>
        key.host === host &&
        key.agentId === user.agentId &&
        (key.allWork || (!user.session && user.taskId !== undefined && key.taskId === user.taskId)),
    );
    return own.find((key) => !key.allWork) ?? own[0];
  }

  /** Counts `n` writes the person let go without a click; on disk before they go. */
  spendWrites(id: string, n: number): Promise<boolean> {
    return this.change((keys) => {
      const key = keys.find((each) => each.id === id);
      const free = key?.writes;
      if (!free || Date.parse(free.until) <= this.now() || free.left < n)
        return { keys, answer: false };
      const next = { ...key, writes: { ...free, left: free.left - n } };
      return { keys: keys.map((each) => (each === key ? next : each)), answer: true };
    });
  }

  used(id: string): Promise<void> {
    const usedAt = new Date(this.now()).toISOString();
    return this.change((keys) => ({
      keys: keys.map((key) => (key.id === id ? { ...key, usedAt } : key)),
      answer: undefined,
    }));
  }

  /** Erases what is over, and what a crash left of a write. */
  async tidy(): Promise<void> {
    if (!this.nodeId()) return;
    await this.change((keys) => ({ keys, answer: undefined }));
    await alone(this.path, () => sweepParts(this.path));
  }
}
