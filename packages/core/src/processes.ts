import { readdirSync, readFileSync } from "node:fs";
import { exec } from "./exec.ts";

/** One process for as long as the computer runs: a pid used again has another start. */
export type Root = {
  pid: number;
  /** When it started, in the system's own terms. */
  started: string;
};

/** A process as the system's table shows it. */
export type Proc = Root & {
  ppid: number;
  /** Its process group: the pid of the one that leads, or led, it. */
  pgrp: number;
  /** The terminal session it belongs to, where the system says: its leader's pid. */
  sid?: number;
  cpuMs: number;
  /** Memory held now, where the table has it; `memoryOf` reads it elsewhere. */
  memoryBytes?: number;
};

export type ProcessTable = Map<number, Proc>;

const linux = process.platform === "linux";
/** Linux counts processor time in hundredths of a second for every program. */
const TICK_MS = 10;
const PS = ["ps", "-axo", "pid=,ppid=,pgid=,rss=,stat=,time=,lstart="];

/** One `/proc/<pid>/stat`; undefined for a process that ended and only waits to be collected. */
export function parseStat(pid: number, text: string): Proc | undefined {
  // The name is in parentheses and may hold anything, spaces and parentheses too.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  if (fields[0] === "Z" || fields[0] === "X") return undefined;
  return {
    pid,
    ppid: Number(fields[1]),
    pgrp: Number(fields[2]),
    sid: Number(fields[3]),
    started: fields[19] ?? "",
    cpuMs: (Number(fields[11]) + Number(fields[12])) * TICK_MS,
  };
}

/** `[[days-]hours:]minutes:seconds[.part]`, as `ps` prints processor time, in ms. */
export function psTime(text: string): number {
  const [days, rest] = text.includes("-") ? text.split("-", 2) : ["0", text];
  const seconds = (rest ?? "").split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  return Math.round((Number(days) * 86_400 + seconds) * 1000);
}

/** One line of `ps`, as PS asks for it. */
export function parsePs(line: string): Proc | undefined {
  const [pid, ppid, pgid, rss, stat, time, ...started] = line.trim().split(/\s+/);
  if (!pid || !ppid || !time || stat?.startsWith("Z")) return undefined;
  return {
    pid: Number(pid),
    ppid: Number(ppid),
    pgrp: Number(pgid),
    started: started.join(" "),
    cpuMs: psTime(time),
    memoryBytes: Number(rss) * 1024,
  };
}

const tableOf = (list: (Proc | undefined)[]): ProcessTable =>
  new Map(list.filter((p) => p !== undefined).map((p) => [p.pid, p]));

/** One process of Linux, undefined once it is gone. */
function readProc(pid: number): Proc | undefined {
  try {
    return parseStat(pid, readFileSync(`/proc/${pid}/stat`, "latin1"));
  } catch {
    return undefined;
  }
}

const pids = (): number[] =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number);

/**
 * Every process on this computer, read at once, with nothing awaited: what is
 * signalled is what was just seen. For looking alone, `lookProcesses`.
 */
export function processes(): ProcessTable {
  if (linux) return tableOf(pids().map(readProc));
  return tableOf(Bun.spawnSync(PS).stdout.toString().split("\n").map(parsePs));
}

/** The same table for what repeats: elsewhere than on Linux it starts a process, not waited for. */
export async function lookProcesses(): Promise<ProcessTable> {
  if (linux) return processes();
  const ps = await exec(PS, { timeoutMs: 10_000 });
  return tableOf(ps.stdout.split("\n").map(parsePs));
}

/** Never init, and never the node itself. */
const spared = (pid: number) => pid <= 1 || pid === process.pid;

/** `first`, all they started and what those started. */
function descendants(first: Proc[], all: ProcessTable): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of all.values()) {
    const siblings = children.get(p.ppid);
    if (siblings) siblings.push(p);
    else children.set(p.ppid, [p]);
  }
  const found = new Map<number, Proc>();
  const queue = [...first];
  for (let p = queue.shift(); p; p = queue.shift()) {
    if (spared(p.pid) || found.has(p.pid)) continue;
    found.set(p.pid, p);
    queue.push(...(children.get(p.pid) ?? []));
  }
  return [...found.values()];
}

/** A process, what it started and the rest of its terminal session; none when its pid is another's now. */
export function treeOf(root: Root, all = processes()): Proc[] {
  const leader = all.get(root.pid);
  if (leader && leader.started !== root.started) return [];
  return descendants(
    [...all.values()].filter((p) => p.pid === root.pid || p.sid === root.pid),
    all,
  );
}

/**
 * A process group the node started, with what its members started. It may have
 * outlived its leader: the system gives no new process a pid that is still a
 * group's id, so it is the node's unless another process has the leader's pid.
 */
export function groupOf(root: Root, all = processes()): Proc[] {
  const leader = all.get(root.pid);
  if (leader && leader.started !== root.started) return [];
  return descendants(
    // Started in a terminal session of its own, so a later job of some shell,
    // whose leader had this pid and left too, is told apart where the system says.
    [...all.values()].filter(
      (p) => p.pgrp === root.pid && (p.sid === undefined || p.sid === root.pid),
    ),
    all,
  );
}

/** The process that has this pid now. */
export function rootOf(pid: number): Root | undefined {
  const found = linux ? readProc(pid) : processes().get(pid);
  return found && { pid: found.pid, started: found.started };
}

/** Those still running, the same processes and not others under their pids. */
export function alive<T extends Root>(list: T[]): T[] {
  if (!list.length) return [];
  const all = linux ? undefined : processes();
  return list.filter((p) => (all ? all.get(p.pid) : readProc(p.pid))?.started === p.started);
}

/** Whether a pid answers at all, which is enough to go on waiting: starting `ps` each time is not. */
function answers(p: Root): boolean {
  if (linux) return readProc(p.pid)?.started === p.started;
  try {
    process.kill(p.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Waits until none of `list` runs, at most `ms`; answers the ones that still do. */
export async function gone<T extends Root>(list: T[], ms: number): Promise<T[]> {
  const deadline = Date.now() + ms;
  while (list.some(answers) && Date.now() < deadline) await Bun.sleep(50);
  return alive(list);
}

function signal(list: Root[], name: "SIGTERM" | "SIGSTOP" | "SIGKILL"): void {
  for (const p of alive(list)) {
    if (spared(p.pid)) continue;
    try {
      process.kill(p.pid, name);
    } catch {
      // It ended, or belongs to another account (sudo).
    }
  }
}

/**
 * Ends processes: asked to (SIGTERM, sent before this returns its promise),
 * then made to (SIGKILL) once `graceMs` passed, with whatever `look` finds
 * then and all they started meanwhile. Answers the ones that run even so.
 */
export async function endProcesses(
  list: Proc[],
  graceMs = 5000,
  look: (all: ProcessTable) => Proc[] = () => [],
): Promise<Proc[]> {
  signal(list, "SIGTERM");
  const left = await gone(list, graceMs);
  const all = processes();
  const more = new Map(descendants([...left, ...look(all)], all).map((p) => [p.pid, p]));
  for (const p of left) more.set(p.pid, p);
  if (!more.size) return [];
  signal([...more.values()], "SIGKILL");
  return gone([...more.values()], 2000);
}

/**
 * Ends processes that would only start again if asked to: each one found is
 * held still, until a look finds no other, and then all go at once. Answers
 * the ones that run even so.
 */
export async function endHeld(look: () => Promise<Proc[]>): Promise<Proc[]> {
  const held = new Map<string, Proc>();
  for (let looks = 0; looks < 50; looks++) {
    const more = (await look()).filter((p) => !held.has(`${p.pid} ${p.started}`));
    if (!more.length) break;
    signal(more, "SIGSTOP");
    for (const p of more) held.set(`${p.pid} ${p.started}`, p);
  }
  signal([...held.values()], "SIGKILL");
  return gone([...held.values()], 2000);
}

/** This start of the computer: pids and start times of another mean nothing now. */
export function bootId(): string {
  try {
    if (linux) return readFileSync("/proc/sys/kernel/random/boot_id", "latin1").trim();
    return Bun.spawnSync(["sysctl", "-n", "kern.bootsessionuuid"]).stdout.toString().trim();
  } catch {
    return "";
  }
}

/**
 * This account's processes a test of their arguments or environment picks, as
 * Linux shows them (elsewhere, none). Read some at a time: there may be a thousand.
 */
export async function matching(
  file: "cmdline" | "environ",
  test: (entries: string[], pid: number) => boolean,
): Promise<Proc[]> {
  if (!linux) return [];
  const found: Proc[] = [];
  for (const [i, pid] of pids().entries()) {
    if (i % 100 === 99) await Bun.sleep(0);
    if (spared(pid)) continue;
    try {
      // Another account's environment cannot be read, so it is never picked by it.
      if (!test(readFileSync(`/proc/${pid}/${file}`, "utf8").split("\0"), pid)) continue;
    } catch {
      continue;
    }
    const p = readProc(pid);
    if (p) found.push(p);
  }
  return found;
}

/** A process's name, to be shown: the process chose it, so nothing in it may move a terminal's cursor. */
export function nameOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8")
      .replace(/[^\p{L}\p{N}\p{P}\p{S}]+/gu, " ")
      .trim();
  } catch {
    return "";
  }
}

function memoryOf(p: Proc): number {
  if (p.memoryBytes !== undefined) return p.memoryBytes;
  try {
    const held = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${p.pid}/status`, "latin1"));
    return Number(held?.[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}

/** What a group of processes had used when last looked at. */
export type Sample = { at: number; cpu: Map<string, number> };
export type Use = { memoryBytes: number; cpuPercent: number };

const keyOf = (p: Proc) => `${p.pid} ${p.started}`;

export function sampleOf(list: Proc[], at = Date.now()): Sample {
  return { at, cpu: new Map(list.map((p) => [keyOf(p), p.cpuMs])) };
}

/** What `list` uses: its memory now, shared pages included, and its processor time since `before`. */
export function useOf(list: Proc[], before: Sample, at = Date.now()): Use {
  let cpu = 0;
  for (const p of list) cpu += Math.max(0, p.cpuMs - (before.cpu.get(keyOf(p)) ?? 0));
  return {
    memoryBytes: list.reduce((sum, p) => sum + memoryOf(p), 0),
    cpuPercent: Math.round((cpu / Math.max(1, at - before.at)) * 1000) / 10,
  };
}
