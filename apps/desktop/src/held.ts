import { chmodSync, futimesSync, openSync, renameSync, statSync } from "node:fs";
import { EXIT_ENDED } from "../../../packages/core/src/app.ts";

/** What the node ends with when only its operator can fix it. */
const EXIT_CONFIG = 78;

/** What the app needs of the program it starts. */
type Running = {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdin: { write(line: string): unknown; flush(): unknown; end(): unknown };
  kill(signal?: NodeJS.Signals): void;
};

export type HeldOptions = {
  spawn: () => Running;
  /** It came or went, or ended by itself with everything it ran. */
  changed: () => void;
  ended: () => void;
  /** It does not stay up; told once until it does again. */
  failing: () => void;
  /** How long it waits before each new try. */
  waits?: readonly number[];
  most?: number;
  /** Up this long, a start went well. */
  steadyMs?: number;
  /** How long it has to end, once asked. */
  endMs?: number;
};

const WAITS = [1000, 2000, 5000, 15_000, 30_000];
/** The tries before it is told: an update that does not work out is undone by the seventh. */
const TRIES = 7;

/**
 * The node, run by the app itself in place of a service: started again when it
 * ends, and ended with the app, however the app ends. Its stdin says both.
 */
export class HeldNode {
  private node: Running | undefined;
  private startedAt = 0;
  private wanted = false;
  private tries = 0;
  private told = false;
  private again: ReturnType<typeof setTimeout> | undefined;
  /** The end of the one before, which the next waits for: one home takes one node. */
  private ending: Promise<unknown> = Promise.resolve();
  /** Asked to end when its work does. */
  finishing = false;
  /** It was paused, and only runs to end what was left. */
  private woken = false;

  constructor(private readonly options: HeldOptions) {}

  /** Whether the app keeps a node running, or tries to. */
  get on(): boolean {
    return this.wanted;
  }

  /** Whether the one it started stays up: another that holds the home ends it at once. */
  get steady(): boolean {
    return (
      this.node !== undefined && Date.now() - this.startedAt >= (this.options.steadyMs ?? 5000)
    );
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.tries = 0;
    this.told = false;
    void this.ending.then(() => {
      if (this.wanted && !this.node) this.run();
    });
  }

  /** Ends the node alone: its sessions wait for the next one. */
  stop(): Promise<boolean> {
    return this.end();
  }

  /**
   * Ends the node with all it runs: with none up, one is started to end what the
   * last one left. False when that may not all have ended.
   */
  async quit(): Promise<boolean> {
    await this.ending;
    return this.end("quit");
  }

  /** Has it end with all it runs as soon as nothing works. */
  finish(): void {
    this.finishing = true;
    // Paused, one is started to end what the last one left.
    if (this.wanted) this.say("finish");
    else {
      this.woken = true;
      this.start();
    }
  }

  stay(): void {
    this.finishing = false;
    if (this.woken) void this.stop();
    else this.say("stay");
  }

  private run(): void {
    clearTimeout(this.again);
    this.startedAt = Date.now();
    let node: Running;
    try {
      node = this.options.spawn();
    } catch {
      this.next(1);
      return;
    }
    this.node = node;
    if (this.finishing) this.say("finish");
    this.options.changed();
    void node.exited.then((code) => {
      if (this.node !== node) return;
      this.node = undefined;
      if (!this.wanted) return;
      if (code === EXIT_ENDED && this.finishing) {
        this.wanted = false;
        this.options.ended();
      } else this.next(code);
    });
  }

  /** Paired, paired again or unpaired, it ends well and starts at once; else it waits longer each time. */
  private next(code: number): void {
    if (Date.now() - this.startedAt >= 60_000) {
      this.tries = 0;
      this.told = false;
    }
    const waits = this.options.waits ?? WAITS;
    const wait = code === 0 ? 200 : (waits[Math.min(this.tries, waits.length - 1)] ?? 0);
    if (code !== 0) this.tries++;
    clearTimeout(this.again);
    this.again = setTimeout(() => this.run(), wait);
    if (!this.told && (code === EXIT_CONFIG || this.tries >= (this.options.most ?? TRIES))) {
      this.told = true;
      this.options.failing();
    }
    this.options.changed();
  }

  private say(line: string): void {
    try {
      this.node?.stdin.write(`${line}\n`);
      this.node?.stdin.flush();
    } catch {
      // It ended meanwhile.
    }
  }

  private end(ask?: "quit"): Promise<boolean> {
    const done = this.endNow(ask);
    this.ending = done.catch(() => {});
    return done;
  }

  private async endNow(ask?: "quit"): Promise<boolean> {
    this.wanted = false;
    this.finishing = false;
    this.woken = false;
    clearTimeout(this.again);
    let { node } = this;
    if (!node) {
      if (!ask) return true;
      try {
        node = this.options.spawn();
      } catch {
        return false;
      }
      this.node = node;
    }
    if (ask) this.say(ask);
    // Without a word, the end of what it reads has it stop.
    else node.stdin.end();
    const late = setTimeout(() => node.kill("SIGKILL"), this.options.endMs ?? 60_000);
    const code = await node.exited;
    clearTimeout(late);
    if (this.node === node) this.node = undefined;
    this.options.changed();
    // Not paired yet, it had nothing to end.
    return code === 0 || code === EXIT_ENDED;
  }
}

/** The log the node writes when no system keeps one; the one before it is kept once. */
export function openLog(path: string, most = 5 * 1024 * 1024): number {
  try {
    if (statSync(path).size > most) renameSync(path, `${path}.1`);
  } catch {
    // None yet.
  }
  const log = openSync(path, "a", 0o600);
  chmodSync(path, 0o600);
  // An update knows by it that the node was started again.
  futimesSync(log, new Date(), new Date());
  return log;
}
