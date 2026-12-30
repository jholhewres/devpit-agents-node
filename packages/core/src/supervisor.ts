import type { WorkPriority } from "@devpit/protocol";
import { z } from "zod";
import { type Alarm, Clock } from "./clock.ts";
import { readJson, writePrivateFile } from "./files.ts";
import { type LogFields, type Logger, silentLogger } from "./logger.ts";
import {
  bootId,
  descendants,
  endProcesses,
  groupOf,
  matching,
  type Proc,
  processes,
  type Root,
  rootOf,
} from "./processes.ts";
import { type Ask, type Entry, isOwners, type Room, StartQueue, type WorkKind } from "./queue.ts";
import { DISK_FULL, type Resources, type Shortage } from "./resources.ts";
import { endTree, Job } from "./windows/kernel.ts";
import { runnable } from "./windows/programs.ts";

const recorded = z.object({
  boot: z.string(),
  groups: z.array(
    z.object({
      kind: z.string(),
      id: z.string(),
      pid: z.number().int().min(2),
      started: z.string().min(1),
    }),
  ),
});

/** From this many places on, the last one is kept for what the operator asks for. */
const KEEPS_ONE_FROM: Record<WorkKind, number> = {
  turn: 2,
  session: 4,
  extraction: Number.POSITIVE_INFINITY,
};
/** What decides which places it may take. */
type Place = Pick<Ask, "kind" | "priority" | "person">;
/** How often what waits for memory or a higher limit is looked at. */
const LOOK_MS = 5000;

/**
 * How a program starts so that all it starts can be ended with it. On Windows
 * a detached one has no console, and each of its own would open a window.
 */
const APART = process.platform === "win32" ? { windowsHide: true } : ({ detached: true } as const);

type SpawnOptions = {
  cwd: string;
  env: Record<string, string>;
};

export type SupervisorOptions = {
  /** Where the groups it started are written down, for the node after this one (0600); without it, nowhere. */
  path?: string;
  /** The most of each kind that run at once. */
  limit: (kind: WorkKind) => number;
  /** What the computer has to give; without it, only the limits count. */
  resources?: Resources;
  clock?: Clock;
  logger?: Logger;
  /** How long what is asked to end has before it is made to (tests). */
  graceMs?: number;
};

/** One piece of work that runs: who it is for, and its processes. */
export class Work {
  readonly since = Date.now();
  /** Its first process: a group's leader, or a pane's. */
  root: Root | undefined;
  private ending: Promise<void> | undefined;
  /** On Windows, which has no process groups: what holds all it starts, however the node ends. */
  private job: Job | undefined;

  constructor(
    readonly kind: WorkKind,
    readonly id: string,
    readonly agentId: string,
    private readonly supervisor: Supervisor,
  ) {}

  /**
   * Starts a program in a process group of its own, so all it starts ends with
   * it. Written down before this settles: give it its input only then. One that
   * could not be written down is ended, and this fails.
   */
  async spawn(cmd: string[], options: SpawnOptions) {
    const proc = Bun.spawn(runnable(cmd, options.env), {
      ...options,
      ...APART,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    await this.track(proc.pid);
    return proc;
  }

  /** A fixed local operation gets no arguments, inherited environment or I/O channels. */
  async runOperation(executable: string, cwd: string): Promise<boolean> {
    const proc = Bun.spawn([executable], {
      cwd,
      env: { PATH: "/usr/bin:/bin" },
      ...APART,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await this.track(proc.pid);
    return (await proc.exited) === 0;
  }

  private async track(pid: number): Promise<void> {
    if (process.platform === "win32") {
      this.job?.close();
      this.job = Job.make();
      if (!this.job.add(pid) && rootOf(pid)) {
        endTree(pid);
        throw new Error("what it starts cannot be held together");
      }
    }
    // One that ended already left no group to look after.
    this.root = rootOf(pid);
    this.ending = undefined;
    try {
      await this.supervisor.record();
    } catch (error) {
      await this.stop();
      throw new Error(`could not write down what runs: ${(error as Error).message}`);
    }
  }

  /** Ends its group, once however often it is asked: SIGTERM is out when this returns. */
  stop(): Promise<void> {
    const { root } = this;
    if (!root) return Promise.resolve();
    this.ending ??= this.supervisor.endGroup(root, `${this.kind} ${this.id}`);
    this.job?.end();
    return this.ending;
  }

  /** It is over: what its group left running is ended, and its place is free. */
  async close(): Promise<void> {
    if (this.kind !== "session") await this.stop();
    this.job?.close();
    this.job = undefined;
    this.supervisor.forget(this);
  }
}

/**
 * Owns what the node runs (docs/runtime.md): how many of each kind at once,
 * which processes belong to what, and that none outlives its work or the node.
 */
export class Supervisor {
  private readonly works = new Set<Work>();
  private readonly changed: (() => void)[] = [];
  /** How much the cloud still waits to hear the end of. */
  private owed = 0;
  private readonly log: Logger;
  private readonly boot = bootId();
  private readonly clock: Clock;
  private readonly queue = new StartQueue();
  /** Looks whether what waits may start, while anything does. */
  private looking: Alarm | undefined;
  /** Writes of the record, one at a time; each writes what runs by then. */
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly options: SupervisorOptions) {
    this.log = options.logger ?? silentLogger;
    this.clock = options.clock ?? new Clock();
  }

  count(kind: WorkKind): number {
    let n = 0;
    for (const work of this.works) if (work.kind === kind) n++;
    return n;
  }

  /** How much runs, of every kind. */
  get running(): number {
    return this.works.size;
  }

  /** Nothing but open sessions runs, and nothing waits to start. */
  get resting(): boolean {
    return this.count("session") === this.works.size && this.queue.length === 0;
  }

  /** Whether anything of an agent runs, or waits to start. */
  holds(agentId: string): boolean {
    return [...this.works].some((w) => w.agentId === agentId) || this.queue.holds(agentId);
  }

  /** Calls back each time work is taken or is over. */
  onChange(listener: () => void): void {
    this.changed.push(listener);
  }

  /**
   * Runs `work`, which ends by telling the cloud how it went. That is after its place was
   * given back, so until then nothing is quiet.
   */
  async answering<T>(work: () => Promise<T>): Promise<T> {
    this.owed++;
    try {
      return await work();
    } finally {
      this.owed--;
      for (const listener of this.changed) listener();
    }
  }

  /**
   * Calls `then` at each change after which nothing runs, waits or has its end to tell.
   * What comes back asks for it now, if that holds.
   */
  whenQuiet(then: () => void): () => void {
    const look = () => {
      if (this.resting && !this.owed) then();
    };
    this.onChange(look);
    return look;
  }

  /** How many wait to start, by priority. */
  waiting(priority: WorkPriority): number {
    return this.queue.count(priority);
  }

  /** What the computer is short of, as last looked at. */
  get shortages(): Shortage[] {
    return this.options.resources?.shortages ?? [];
  }

  /** Its disk is full: nothing starts and nothing waits, as room there rarely comes back by itself. */
  get diskFull(): boolean {
    return this.options.resources?.diskFull ?? false;
  }

  /** Why new work was refused, for who asked: the places are all taken, or the computer is short of something. */
  refusal(ask: Ask): { code: string; message: string } {
    if (this.diskFull) return DISK_FULL;
    const why = {
      memory: "This computer is short of memory",
      limit: `This computer is running as many ${ask.kind === "session" ? "sessions" : "messages"} at once as it may`,
    }[this.queue.reason(ask, this.room()) ?? "limit"];
    return { code: "limit", message: `${why}, so this did not start. Try again in a while.` };
  }

  /**
   * The same for the log, with the figures behind it. `waited` is work that
   * would fit by now: it waited too long, or had no room to wait.
   */
  refusalFields(ask: Ask): LogFields {
    const { kind } = ask;
    if (this.diskFull) return { reason: "disk" };
    const reason = this.queue.reason(ask, this.room()) ?? "waited";
    const figures = this.options.resources?.figures;
    if (reason === "memory") return { reason, ...figures };
    const kept = this.kept(ask);
    return {
      reason,
      running: this.count(kind),
      max: this.options.limit(kind),
      ...(kept ? { keptForOperator: kept } : {}),
    };
  }

  /**
   * Takes a place for new work, now or when its turn comes. Undefined when it
   * was refused: it does not fit and may not wait, the queue or the disk is full, it waited
   * too long, or `leave` took it out.
   */
  async place(ask: Ask): Promise<Work | undefined> {
    const { promise, resolve } = Promise.withResolvers<Work | undefined>();
    const entry: Entry = {
      ...ask,
      at: this.clock.now(),
      // Its place is taken as it is let in, so the next one is counted against it.
      settle: (admitted) => {
        if (admitted) this.options.resources?.started();
        resolve(admitted ? this.adopt(ask.kind, ask.id, ask.agentId) : undefined);
      },
    };
    this.queue.add(entry);
    await this.look();
    if (!this.queue.has(entry)) return promise;
    if (ask.onWait && !entry.first && this.queue.reason(ask, this.room()) === "limit")
      entry.first = ask.makesPlace?.() ?? false;
    if (!ask.onWait) this.queue.drop(ask.kind, ask.id);
    else this.queue.trim();
    if (ask.onWait && this.queue.has(entry)) {
      // With nothing else in its way it waits for those before it: for a place too.
      const reason = this.queue.reason(ask, this.room()) ?? "limit";
      ask.onWait({ reason, ahead: this.queue.ahead(entry, entry.at) });
      this.looking ??= this.clock.every(LOOK_MS, () => void this.look());
    }
    return promise;
  }

  /** Takes out what waits, as when it is cancelled; false when it does not wait. */
  leave(kind: WorkKind, id: string): boolean {
    return this.queue.drop(kind, id);
  }

  private async look(): Promise<void> {
    await this.options.resources?.refresh();
    this.admit();
  }

  private admit(): void {
    if (this.diskFull) this.queue.clear();
    this.queue.admit(this.clock.now(), () => this.room());
    if (this.queue.length) return;
    this.looking?.cancel();
    this.looking = undefined;
  }

  private room(): Room {
    return {
      shortages: this.shortages,
      // While agents' turns have no place left, no NanoBot starts either.
      fits: (ask) =>
        this.free(ask) &&
        (ask.kind !== "extraction" || this.free({ kind: "turn", priority: "operator" })),
    };
  }

  private free(ask: Place): boolean {
    return this.count(ask.kind) < this.options.limit(ask.kind) - this.kept(ask);
  }

  /**
   * The last place is the operator's, so neither agents that write to each other nor the people
   * of a team can take every one.
   */
  private kept(ask: Place): number {
    return !isOwners(ask) && this.options.limit(ask.kind) >= KEEPS_ONE_FROM[ask.kind] ? 1 : 0;
  }

  /** Takes back work that outlived a node, whatever the limit. */
  adopt(kind: WorkKind, id: string, agentId: string): Work {
    const work = new Work(kind, id, agentId, this);
    this.works.add(work);
    for (const listener of this.changed) listener();
    return work;
  }

  forget(work: Work): void {
    if (!this.works.delete(work)) return;
    if (this.queue.length) void this.look();
    // Left in the file, it would only be looked for in vain.
    if (work.kind !== "session") this.record().catch(() => {});
    for (const listener of this.changed) listener();
  }

  /** Writes down the groups that run. Sessions are not among them: tmux keeps those. */
  record(): Promise<void> {
    const { path } = this.options;
    if (!path) return Promise.resolve();
    const run = this.writing.then(() => {
      const groups = [...this.works]
        .filter((w) => w.kind !== "session" && w.root)
        .map((w) => ({ kind: w.kind, id: w.id, ...(w.root as Root) }));
      return writePrivateFile(path, `${JSON.stringify({ boot: this.boot, groups })}\n`);
    });
    this.writing = run.catch(() => {});
    return run;
  }

  async endGroup(root: Root, what: string): Promise<void> {
    const group = groupOf(root);
    // One that left the group is known only by its parent, which may end first.
    const kin = descendants(group, processes());
    const left = await endProcesses(group, this.options.graceMs ?? 5000, (all) => [
      ...groupOf(root, all),
      ...kin.filter((p) => all.get(p.pid)?.started === p.started),
    ]);
    if (left.length)
      this.log.warn("processes the node ended still run", {
        what,
        pids: left.map((p) => p.pid).join(","),
      });
  }

  /**
   * Ends what a node that died left running: the groups it had written down,
   * and one it started but had no time to, which `ours` knows by its arguments.
   * Only for the one node that holds this home. Answers how many it ended.
   */
  async reconcile(ours: (args: string[]) => boolean = () => false): Promise<number> {
    const { path } = this.options;
    const found = new Map<number, Root>();
    if (path) {
      const file = recorded.safeParse(await readJson(path).catch(() => undefined));
      // A pid from before the computer restarted says nothing about this one.
      if (file.success && this.boot && file.data.boot === this.boot)
        for (const { pid, started } of file.data.groups) found.set(pid, { pid, started });
    }
    // Only one that leads its group: what merely names the same files is not the node's.
    for (const p of await matching("cmdline", ours)) if (p.pgrp === p.pid) found.set(p.pid, p);
    const all = processes();
    const running = [...found.values()].filter((root) => {
      const group = groupOf(root, all);
      // Without its leader it is known by its terminal session alone; macOS does not tell that.
      return group.length > 0 && (all.has(root.pid) || group.every((p) => p.sid !== undefined));
    });
    if (running.length)
      this.log.warn("ending what the node before this one left running", {
        groups: running.length,
      });
    await Promise.all(running.map((root) => this.endGroup(root, "left by the last node")));
    if (path && found.size) await this.record().catch(() => {});
    return running.length;
  }
}

/** Processes by name and pid, for the log. */
export function namesOf(list: Proc[], name: (pid: number) => string): string {
  return list
    .slice(0, 20)
    .map((p) => `${name(p.pid) || "?"}(${p.pid})`)
    .join(",");
}
