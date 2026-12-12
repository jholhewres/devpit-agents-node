import { readdirSync, readFileSync } from "node:fs";
import type { NodeRuntime } from "@devpit/protocol";
import type { Alarm, Clock } from "./clock.ts";

/** A shorter look than this says nothing of the processor: the one before it stands. */
const SHORTEST_MS = 1000;
/** While work runs the clock wakes this often, so its delay is known and not guessed. */
const BEAT_MS = 250;

type Own = Pick<NodeRuntime, "cpuPercent" | "loopDelayMs">;
type Told = Pick<NodeRuntime, "sessionsByState" | "queue" | "pressure">;

/** Linux says it in `/proc`; elsewhere it is left out rather than asked of another program. */
function threads(): number | undefined {
  try {
    const said = /^Threads:\s+(\d+)/m.exec(readFileSync("/proc/self/status", "latin1"))?.[1];
    return said ? Number(said) : undefined;
  } catch {
    return undefined;
  }
}

function openFiles(): number | undefined {
  try {
    return readdirSync("/proc/self/fd").length;
  } catch {
    return undefined;
  }
}

/** What the node itself costs, for health, `devpit-node status` and the local page. */
export class Meter {
  private cpu = process.cpuUsage();
  private at = performance.now();
  private own: Own = { cpuPercent: 0, loopDelayMs: { p99: 0, max: 0 } };
  private beat: Alarm | undefined;

  constructor(
    private readonly clock: Clock,
    /** What only the rest of the node knows. */
    private readonly told: () => Told,
  ) {}

  /** Whether anything runs: with nothing to delay, an idle node is not woken to measure. */
  watch(running: boolean): void {
    if (running) this.beat ??= this.clock.every(BEAT_MS, () => {});
    else {
      this.beat?.cancel();
      this.beat = undefined;
    }
  }

  /** The numbers since the last look. */
  read(): NodeRuntime {
    const elapsed = performance.now() - this.at;
    if (elapsed >= SHORTEST_MS) {
      const { user, system } = process.cpuUsage(this.cpu);
      const delays = this.clock.takeDelays().sort((a, b) => a - b);
      const round = (ms: number | undefined) => Math.round((ms ?? 0) * 10) / 10;
      this.own = {
        cpuPercent: round((user + system) / 10 / elapsed),
        loopDelayMs: {
          p99: round(delays[Math.ceil(delays.length * 0.99) - 1]),
          max: round(delays.at(-1)),
        },
      };
      this.cpu = process.cpuUsage();
      this.at = performance.now();
    }
    const [tasks, files] = [threads(), openFiles()];
    return {
      memoryBytes: process.memoryUsage.rss(),
      ...this.own,
      ...(tasks !== undefined ? { threads: tasks } : {}),
      ...(files !== undefined ? { openFiles: files } : {}),
      ...this.told(),
    };
  }
}
