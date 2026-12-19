import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { availableParallelism, cpus, freemem, loadavg, totalmem } from "node:os";
import type { Limits } from "@devpit/protocol";
import { exec } from "./exec.ts";

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** What this computer, or the container the node runs in, has to give. */
export type Computer = {
  cores: number;
  totalBytes: number;
  /** Those its load is spread over: the whole computer's, whatever a container has of them. */
  loadCores?: number;
};
/** What it has free now. */
export type Free = {
  availableBytes: number;
  load1: number;
  /** On the disk the node keeps its files on; left out when it cannot be told. */
  diskBytes?: number;
};

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return undefined;
  }
}

/** The control groups the node is in, its own first: each may limit it (cgroup v2, Linux only). */
function groups(): string[] {
  const own = /^0::(\/.*)$/m.exec(read("/proc/self/cgroup") ?? "")?.[1];
  if (own === undefined || own.includes("..")) return [];
  const found: string[] = [];
  for (let path = own.replace(/\/$/, ""); ; path = path.slice(0, path.lastIndexOf("/"))) {
    found.push(`/sys/fs/cgroup${path}`);
    if (!path) return found;
  }
}

const number = (text: string | undefined): number | undefined => {
  const value = text === undefined ? Number.NaN : Number.parseInt(text, 10);
  return Number.isFinite(value) ? value : undefined;
};

export function computer(): Computer {
  // A container has its own processors, while the load it sees is of all the computer's.
  let cores = availableParallelism();
  const loadCores = Math.max(cores, cpus().length);
  let totalBytes = totalmem();
  for (const group of groups()) {
    // `<quota> <period>`, or `max <period>` for none.
    const [quota, period] = (read(`${group}/cpu.max`) ?? "").split(" ").map(number);
    if (quota && period) cores = Math.min(cores, quota / period);
    totalBytes = Math.min(totalBytes, number(read(`${group}/memory.max`)) ?? totalBytes);
  }
  return { cores: Math.max(1, Math.floor(cores)), totalBytes, loadCores };
}

/** Free memory as Linux counts it, in the tightest of the groups the node is in. */
function linuxAvailable(meminfo: string): number {
  const system = number(/^MemAvailable:\s+(\d+) kB/m.exec(meminfo)?.[1]);
  let available = system === undefined ? freemem() : system * 1024;
  for (const group of groups()) {
    const max = number(read(`${group}/memory.max`));
    const used = number(read(`${group}/memory.current`));
    if (max === undefined || used === undefined) continue;
    // File pages nobody uses now are given back when asked for.
    const spare = number(/^inactive_file (\d+)/m.exec(read(`${group}/memory.stat`) ?? "")?.[1]);
    available = Math.min(available, max - used + (spare ?? 0));
  }
  return Math.max(0, available);
}

/** Elsewhere the system says how much is free only through a program of its own. */
async function darwinAvailable(): Promise<number> {
  const level = await exec(["/usr/sbin/sysctl", "-n", "kern.memorystatus_level"], {
    timeoutMs: 5000,
  });
  const percent = number(level.stdout);
  return percent === undefined ? totalmem() : (totalmem() * percent) / 100;
}

/** `folder` is on the disk that counts. */
export async function freeNow(folder?: string): Promise<Free> {
  const meminfo = read("/proc/meminfo");
  const disk = folder ? await statfs(folder).catch(() => undefined) : undefined;
  return {
    ...(disk ? { diskBytes: disk.bavail * disk.bsize } : {}),
    availableBytes:
      meminfo !== undefined
        ? linuxAvailable(meminfo)
        : process.platform === "darwin"
          ? await darwinAvailable()
          : freemem(),
    load1: loadavg()[0] ?? 0,
  };
}

const between = (low: number, value: number, high: number) =>
  Math.min(high, Math.max(low, Math.floor(value)));

/** The most a computer takes at once unless its operator says otherwise (docs/runtime.md). */
export function ceilingOf({ cores, totalBytes }: Computer): Required<Limits> {
  return {
    maxSessions: between(2, Math.min(2 * cores, (totalBytes - 2 * GB) / (600 * MB)), 24),
    maxTurns: between(1, Math.min(cores, totalBytes / (2 * GB)), 8),
    maxExtractions: between(1, cores / 4, 3),
  };
}

/** What a CLI takes some seconds after it starts, held back for it until it has. */
const START_BYTES = 400 * MB;
const START_MS = 60_000;
/** Over this many waiting on each processor, only what the operator asked for starts. */
const BUSY_LOAD = 2;
/** With less free than this nothing new starts: what runs still has its files to write. */
const DISK_BYTES = 200 * MB;
/** Why work was refused then, as the cloud is told. */
export const DISK_FULL = {
  code: "disk_full",
  message: "This computer's disk is full, so nothing new starts on it.",
};

export type Shortage = "memory" | "load";

/**
 * Says whether the computer can take more. Memory is short under a tenth of
 * the total (512 MB to 2 GB), and stays so until it is a quarter over that.
 */
export class Resources {
  private short = false;
  private starts: number[] = [];
  private free: Free | undefined;

  constructor(
    private readonly total: Computer = computer(),
    private readonly look: () => Promise<Free> = () => freeNow(),
    private readonly now: () => number = Date.now,
  ) {}

  get ceiling(): Required<Limits> {
    return ceilingOf(this.total);
  }

  get floorBytes(): number {
    return Math.min(2 * GB, Math.max(512 * MB, this.total.totalBytes / 10));
  }

  /** Something starts: what it will take is counted before it shows. */
  started(): void {
    this.starts.push(this.now());
  }

  /** Looks at the computer again; what cannot be read is not held against anyone. */
  async refresh(): Promise<void> {
    this.free = await this.look().catch(() => undefined);
  }

  /** Whether its disk has no room for new work, as last looked at. */
  get diskFull(): boolean {
    return (this.free?.diskBytes ?? Number.POSITIVE_INFINITY) < DISK_BYTES;
  }

  /**
   * What says whether it is short, as last looked at, for the log: the memory
   * left once what just started has taken its own, the load, and what each is
   * held to. Undefined when the computer could not be read.
   */
  get figures(): Record<"freeMb" | "floorMb" | "load" | "maxLoad", number> | undefined {
    const { free } = this;
    if (!free) return undefined;
    // Sets whether memory is short, which raises its floor.
    void this.shortages;
    return {
      freeMb: Math.floor(this.left(free) / MB),
      floorMb: Math.ceil((this.floorBytes * (this.short ? 1.25 : 1)) / MB),
      load: Math.round(free.load1 * 100) / 100,
      maxLoad: this.maxLoad,
    };
  }

  private get maxLoad(): number {
    return BUSY_LOAD * (this.total.loadCores ?? this.total.cores);
  }

  private left(free: Free): number {
    return free.availableBytes - this.starts.length * START_BYTES;
  }

  /** What it is short of, as last looked at. */
  get shortages(): Shortage[] {
    if (!this.free) return [];
    const now = this.now();
    this.starts = this.starts.filter((at) => now - at < START_MS);
    this.short = this.left(this.free) < this.floorBytes * (this.short ? 1.25 : 1);
    return [
      ...(this.short ? (["memory"] as const) : []),
      ...(this.free.load1 > this.maxLoad ? (["load"] as const) : []),
    ];
  }
}
