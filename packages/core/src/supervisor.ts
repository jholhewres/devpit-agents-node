import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import {
  bootId,
  endProcesses,
  groupOf,
  matching,
  type Proc,
  processes,
  type Root,
  rootOf,
} from "./processes.ts";

/** What runs for long; each kind has a limit of its own. */
export type WorkKind = "session" | "turn" | "extraction";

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

type SpawnOptions = {
  cwd: string;
  env: Record<string, string>;
};

export type SupervisorOptions = {
  /** Where the groups it started are written down, for the node after this one (0600); without it, nowhere. */
  path?: string;
  /** The most of each kind that run at once. */
  limit: (kind: WorkKind) => number;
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
    const proc = Bun.spawn(cmd, {
      ...options,
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    // One that ended already left no group to look after.
    this.root = rootOf(proc.pid);
    this.ending = undefined;
    try {
      await this.supervisor.record();
    } catch (error) {
      await this.stop();
      throw new Error(`could not write down what runs: ${(error as Error).message}`);
    }
    return proc;
  }

  /** Ends its group, once however often it is asked: SIGTERM is out when this returns. */
  stop(): Promise<void> {
    const { root } = this;
    if (!root) return Promise.resolve();
    this.ending ??= this.supervisor.endGroup(root, `${this.kind} ${this.id}`);
    return this.ending;
  }

  /** It is over: what its group left running is ended, and its place is free. */
  async close(): Promise<void> {
    if (this.kind !== "session") await this.stop();
    this.supervisor.forget(this);
  }
}

/**
 * Owns what the node runs (docs/runtime.md): how many of each kind at once,
 * which processes belong to what, and that none outlives its work or the node.
 */
export class Supervisor {
  private readonly works = new Set<Work>();
  private readonly freed: (() => void)[] = [];
  private readonly changed: (() => void)[] = [];
  private readonly log: Logger;
  private readonly boot = bootId();
  /** Writes of the record, one at a time; each writes what runs by then. */
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly options: SupervisorOptions) {
    this.log = options.logger ?? silentLogger;
  }

  count(kind: WorkKind): number {
    let n = 0;
    for (const work of this.works) if (work.kind === kind) n++;
    return n;
  }

  /** Whether as many of a kind run as may. */
  full(kind: WorkKind): boolean {
    return this.count(kind) >= this.options.limit(kind);
  }

  /** Calls back each time a place is free again. */
  onFree(listener: () => void): void {
    this.freed.push(listener);
  }

  /** Calls back each time work is taken or is over. */
  onChange(listener: () => void): void {
    this.changed.push(listener);
  }

  /** Takes a place for new work; undefined when as many of its kind run as may. */
  open(kind: WorkKind, id: string, agentId: string): Work | undefined {
    if (this.full(kind)) return undefined;
    return this.adopt(kind, id, agentId);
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
    // Left in the file, it would only be looked for in vain.
    if (work.kind !== "session") this.record().catch(() => {});
    for (const listener of [...this.changed, ...this.freed]) listener();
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
    const left = await endProcesses(groupOf(root), this.options.graceMs ?? 5000, (all) =>
      groupOf(root, all),
    );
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
