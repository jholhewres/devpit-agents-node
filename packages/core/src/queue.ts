import type { WorkPriority } from "@devpit/protocol";
import type { Shortage } from "./resources.ts";

/** What runs for long; each kind has a limit of its own. */
export type WorkKind = "session" | "turn" | "extraction";

/** Highest first: the order they start in. */
export const PRIORITIES = [
  "operator",
  "agent",
  "schedule",
  "background",
] as const satisfies readonly WorkPriority[];
const rank = (priority: WorkPriority) => PRIORITIES.indexOf(priority);

/** The lower of two: what the cloud says may lower what the node sees for itself, never raise it. */
export function lower(a: WorkPriority, b: WorkPriority): WorkPriority {
  return rank(a) >= rank(b) ? a : b;
}

export type Waiting = { reason: "limit" | Shortage; ahead: number };

export type Ask = {
  kind: WorkKind;
  id: string;
  agentId: string;
  priority: WorkPriority;
  /** How much the queue holds for it: the size of what asked. */
  size: number;
  /** Told once when it has to wait. Without it, what does not fit now is refused. */
  onWait?: (waiting: Waiting) => void;
};

export type Entry = Ask & { at: number; settle: (admitted: boolean) => void };

/** What may start now: free places by kind and priority, and what the computer is short of. */
export type Room = { fits: (entry: Ask) => boolean; shortages: Shortage[] };

const MAX_ENTRIES = 100;
/** Some of them are the operator's, whatever else waits. */
const OPERATOR_ENTRIES = 20;
/** In characters: a turn with the most documents and pictures takes some 14 Mi. */
const MAX_SIZE = 32 * 1024 * 1024;
/** Entries up to this never fill the queue by size, so none of them goes for it. */
const SMALL = MAX_SIZE / MAX_ENTRIES;
/** After this long one goes a class up in the order, never among the operator's. */
const AGES_MS = 5 * 60_000;
/**
 * A session or a NanoBot that waited this long is refused. What asked for the
 * session has moved on, and the cloud gives a run up some time after. A turn
 * waits as long as the cloud lets it.
 */
const WAITS_MS = 60 * 60_000;

/** What waits to start, in the order it will (docs/runtime.md). It starts nothing itself. */
export class StartQueue {
  private entries: Entry[] = [];

  get length(): number {
    return this.entries.length;
  }

  count(priority: WorkPriority): number {
    return this.entries.filter((e) => e.priority === priority).length;
  }

  has(entry: Entry): boolean {
    return this.entries.includes(entry);
  }

  holds(agentId: string): boolean {
    return this.entries.some((e) => e.agentId === agentId);
  }

  add(entry: Entry): void {
    this.entries.push(entry);
  }

  /** Takes one out, as when it is cancelled; false when it does not wait. */
  drop(kind: WorkKind, id: string): boolean {
    const entry = this.entries.find((e) => e.kind === kind && e.id === id);
    if (entry) this.settle(entry, false);
    return entry !== undefined;
  }

  clear(): void {
    for (const entry of [...this.entries]) this.settle(entry, false);
  }

  /** Why one cannot start now; undefined when it can. */
  reason(entry: Ask, room: Room): Waiting["reason"] | undefined {
    if (!room.fits(entry)) return "limit";
    if (room.shortages.includes("memory")) return "memory";
    // Busy processors slow what runs; the operator decides whether that matters.
    return entry.priority !== "operator" && room.shortages.includes("load") ? "load" : undefined;
  }

  /** How many of its kind start before it. */
  ahead(entry: Entry, now: number): number {
    return this.ordered(now)
      .filter((e) => e.kind === entry.kind)
      .indexOf(entry);
  }

  /** Lets in what may start, first in order first; `room` is asked anew after each. */
  admit(now: number, room: () => Room): void {
    for (const entry of this.ordered(now)) {
      if (entry.kind !== "turn" && now - entry.at >= WAITS_MS) this.settle(entry, false);
      else if (!this.reason(entry, room())) this.settle(entry, true);
    }
  }

  /**
   * Holds it to its limits: past them, the newest of the lowest class goes. For the size,
   * only of those that are large: a few with documents do not cost the others their place.
   */
  trim(): void {
    const over = () => {
      const others = this.entries.filter((e) => e.priority !== "operator");
      if (others.length > MAX_ENTRIES - OPERATOR_ENTRIES) return others;
      if (this.entries.length > MAX_ENTRIES) return this.entries;
      const size = this.entries.reduce((sum, e) => sum + e.size, 0);
      return size > MAX_SIZE ? this.entries.filter((e) => e.size > SMALL) : [];
    };
    for (let among = over(); among.length; among = over()) {
      const last = among.reduce((a, b) => (rank(b.priority) >= rank(a.priority) ? b : a));
      this.settle(last, false);
    }
  }

  private settle(entry: Entry, admitted: boolean): void {
    this.entries.splice(this.entries.indexOf(entry), 1);
    entry.settle(admitted);
  }

  private ordered(now: number): Entry[] {
    const place = (e: Entry) => {
      const own = rank(e.priority);
      const up = Math.floor((now - e.at) / AGES_MS);
      return own === 0 ? 0 : Math.max(1, own - up);
    };
    // Sorting keeps the order they came in within a class.
    return [...this.entries].sort((a, b) => place(a) - place(b) || a.at - b.at);
  }
}
