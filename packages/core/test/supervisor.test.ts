import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  bootId,
  groupOf,
  nameOf,
  parsePs,
  parseStat,
  processes,
  psTime,
  rootOf,
  Supervisor,
  turnOf,
} from "@devpit/node-core";
import { writePrivateFile } from "../src/files.ts";
import { eventually } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

const linux = process.platform === "linux";

let home: Awaited<ReturnType<typeof tempHome>>;
let path: string;
let started: number[];

beforeEach(async () => {
  home = await tempHome("dpn-sup-");
  path = join(home.home, "run", "owned.json");
  await mkdir(join(home.home, "run"));
  started = [];
});
afterEach(async () => {
  for (const pid of started) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {}
    }
  }
  await home.cleanup();
});

const make = (limit = 4) => new Supervisor({ path, limit: () => limit, graceMs: 300 });
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
const runs = (pid: number) => rootOf(pid) !== undefined;
const recorded = async () => (await Bun.file(path).json()) as { boot: string; groups: unknown[] };

/** Starts a shell under `work`, with `script`, and waits for the pids it prints. */
async function shell(work: ReturnType<Supervisor["adopt"]>, script: string, count: number) {
  const proc = await work.spawn(["sh", "-c", script], { cwd: home.home, env });
  started.push(proc.pid);
  let text = "";
  for await (const chunk of proc.stdout) {
    text += new TextDecoder().decode(chunk);
    if (text.trim().split("\n").filter(Boolean).length >= count) break;
  }
  const pids = text.trim().split("\n").filter(Boolean).map(Number);
  started.push(...pids);
  return { proc, pids };
}
const DEAF = `sh -c 'trap "" TERM; echo $$; while :; do sleep 1; done'`;

describe("the supervisor", () => {
  test("no more of a kind run than may; ending one frees its place", async () => {
    const supervisor = new Supervisor({ limit: (kind) => (kind === "turn" ? 2 : 1) });
    const place = (kind: "turn" | "session", id: string) =>
      supervisor.place({ kind, id, agentId: "x", priority: "operator", size: 1 });
    const a = await place("turn", "a");
    await place("turn", "b");
    expect(await place("turn", "c")).toBeUndefined();
    // Each kind is counted on its own.
    expect(await place("session", "s")).toBeDefined();
    expect(await place("session", "t")).toBeUndefined();
    await a?.close();
    expect(await place("turn", "c")).toBeDefined();
    expect(supervisor.count("turn")).toBe(2);
  });

  test("work that outlived a node comes back past the limit, and counts", async () => {
    const supervisor = make(1);
    supervisor.adopt("session", "a", "x");
    supervisor.adopt("session", "b", "x");
    expect(supervisor.count("session")).toBe(2);
    const ask = { kind: "session", id: "c", agentId: "x", priority: "operator", size: 1 } as const;
    expect(await supervisor.place(ask)).toBeUndefined();
  });

  test("what runs is written down before it gets its input, and struck out after", async () => {
    const supervisor = make();
    const work = supervisor.adopt("turn", "t1", "x");
    const { proc } = await shell(work, "echo $$; sleep 60", 1);
    const file = await recorded();
    expect(file.groups).toEqual([{ kind: "turn", id: "t1", ...rootOf(proc.pid) }]);
    expect(file.boot).toBe(bootId());
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await work.close();
    expect(runs(proc.pid)).toBe(false);
    await eventually(async () => (await recorded()).groups.length === 0);
  });

  test("a program that could not be written down is ended, and the start fails", async () => {
    const supervisor = new Supervisor({
      path: "/proc/nowhere/owned.json",
      limit: () => 1,
      graceMs: 300,
    });
    const work = supervisor.adopt("turn", "t1", "x");
    const pid = join(home.home, "pid");
    await expect(
      work.spawn(["sh", "-c", `echo $$ > ${pid}; sleep 60`], { cwd: home.home, env }),
    ).rejects.toThrow("could not write down");
    const text = (await Bun.file(pid).exists()) ? await Bun.file(pid).text() : "";
    if (text) expect(runs(Number(text))).toBe(false);
  });

  test("a leader that leaves first takes nothing with it: the rest of its group is ended", async () => {
    const supervisor = make();
    const work = supervisor.adopt("turn", "t1", "x");
    // The CLI ends on its own while a server it started ignores SIGTERM.
    const { proc, pids } = await shell(work, `${DEAF} & sleep 0.3`, 1);
    await proc.exited;
    expect(runs(pids[0] as number)).toBe(true);
    await work.close();
    expect(runs(pids[0] as number)).toBe(false);
  });

  test("a daemon that left the group is not the node's to end", async () => {
    if (!linux) return;
    const supervisor = make();
    const work = supervisor.adopt("turn", "t1", "x");
    const { pids } = await shell(work, "sh -c 'setsid sleep 60 & echo $!'; sleep 60", 1);
    // Printed before it has a terminal session of its own.
    await eventually(async () => processes().get(pids[0] as number)?.sid === pids[0]);
    await work.close();
    expect(runs(pids[0] as number)).toBe(true);
  });
});

describe("a node that died", () => {
  test("what its turns ran is ended by the next one, leader or not", async () => {
    const before = make();
    const a = await shell(before.adopt("turn", "a", "x"), `${DEAF} & echo $$; wait`, 2);
    const b = await shell(before.adopt("turn", "b", "x"), `${DEAF} & sleep 0.3`, 1);
    await b.proc.exited;
    const all = [...a.pids, ...b.pids];
    expect(all.map(runs)).toEqual([true, true, true]);
    // Nothing is said to the first: it is gone, as after a `kill -9`.
    // Elsewhere than on Linux a group that lost its leader is not known for sure, so it is left.
    expect(await make().reconcile()).toBe(linux ? 2 : 1);
    expect(all.map(runs)).toEqual([false, false, !linux]);
    expect((await recorded()).groups).toEqual([]);
    expect(await make().reconcile()).toBe(0);
  });

  test("abuse case: a pid now another process's, or of another boot, is never signalled", async () => {
    const other = Bun.spawn(["sleep", "60"], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    started.push(other.pid);
    const root = rootOf(other.pid) as { pid: number; started: string };
    const group = { kind: "turn", id: "a", ...root };
    // As the node writes it: one others could write is refused before it is read.
    const write = (value: unknown) => writePrivateFile(path, JSON.stringify(value));
    await write({ boot: bootId(), groups: [{ ...group, started: "1" }] });
    expect(await make().reconcile()).toBe(0);
    await write({ boot: "another", groups: [group] });
    expect(await make().reconcile()).toBe(0);
    // Damaged, or with a pid no one may signal: nothing is taken from it.
    for (const pid of [1, 0, -1, process.pid]) {
      await write({ boot: bootId(), groups: [{ ...group, pid }] });
      await make().reconcile();
    }
    await writePrivateFile(path, "{ not json");
    expect(await make().reconcile()).toBe(0);
    expect(runs(other.pid)).toBe(true);
    // The same entry, whole, is what would have ended it.
    await write({ boot: bootId(), groups: [group] });
    expect(await make().reconcile()).toBe(1);
    expect(runs(other.pid)).toBe(false);
  });

  test("a turn it had no time to write down is known by its arguments; a look-alike is spared", async () => {
    if (!linux) return;
    const runDir = join(home.home, "run", "agents");
    const config = join(runDir, "ag1", "mcp.json");
    const script = "sleep 60; :";
    const spawn = (args: string[], detached = true) => {
      const proc = Bun.spawn(["sh", "-c", script, ...args], {
        detached,
        stdio: ["ignore", "ignore", "ignore"],
      });
      started.push(proc.pid);
      return proc.pid;
    };
    const turn = spawn(["claude", "--mcp-config", config]);
    const otherHome = spawn(["claude", "--mcp-config", join(`${runDir}-dev`, "ag1", "mcp.json")]);
    const reader = spawn(["less", config]);
    const notLeader = spawn(["claude", "--mcp-config", config], false);
    await Bun.sleep(100);
    expect(await make().reconcile(turnOf(runDir))).toBe(1);
    expect([turn, otherHome, reader, notLeader].map(runs)).toEqual([false, true, true, true]);
  });
});

describe("the process table", () => {
  test("a name with spaces and parentheses does not shift the fields; a zombie is no process", () => {
    const fields = `1 10 11 0 -1 4194560 1 2 3 4 25 75 0 0 20 0 1 0 98765 1000 200`;
    expect(parseStat(42, `42 (a) b (c)) S ${fields}`)).toEqual({
      pid: 42,
      ppid: 1,
      pgrp: 10,
      sid: 11,
      started: "98765",
      cpuMs: 1000,
    });
    expect(parseStat(42, `42 (x) Z ${fields}`)).toBeUndefined();
  });

  test("ps lines are read as macOS prints them", () => {
    expect(parsePs("  501   1   501 Ss   1:02.50 Fri Dec 11 10:00:01 2026")).toEqual({
      pid: 501,
      ppid: 1,
      pgrp: 501,
      cpuMs: 62_500,
      started: "Fri Dec 11 10:00:01 2026",
    });
    expect(parsePs("501 1 501 Z 0:00.00 Fri Dec 11 10:00:01 2026")).toBeUndefined();
    expect(parsePs("")).toBeUndefined();
    expect(psTime("2-03:04:05")).toBe((2 * 86_400 + 3 * 3600 + 4 * 60 + 5) * 1000);
  });

  test("abuse case: a group whose leader is gone is told from a later one with its number", () => {
    const proc = { ppid: 1, started: "9", cpuMs: 0 };
    const table = new Map([
      [51, { ...proc, pid: 51, pgrp: 50, sid: 50 }],
      // A shell's pipeline whose first command had pid 50 and left: another terminal session.
      [52, { ...proc, pid: 52, pgrp: 50, sid: 40 }],
    ]);
    expect(groupOf({ pid: 50, started: "1" }, table).map((p) => p.pid)).toEqual([51]);
    const taken = new Map(table).set(50, { ...proc, pid: 50, pgrp: 50, sid: 50 });
    expect(groupOf({ pid: 50, started: "1" }, taken)).toEqual([]);
  });

  test("abuse case: a process's name cannot act on the terminal it is shown in", async () => {
    if (!linux) return;
    const evil = join(home.home, "\x1b[2K\rok\x07");
    await Bun.write(evil, Bun.file(Bun.which("sleep") as string));
    await chmod(evil, 0o755);
    const proc = Bun.spawn([evil, "60"], { stdio: ["ignore", "ignore", "ignore"] });
    started.push(proc.pid);
    await eventually(async () => nameOf(proc.pid).includes("ok"));
    expect(nameOf(proc.pid)).toBe("[2K ok");
  });

  test("this process is in the table, and no list of what to end ever holds it", async () => {
    const me = processes().get(process.pid);
    expect(me?.started).toBe(rootOf(process.pid)?.started as string);
    if (me) expect(groupOf(me).map((p) => p.pid)).not.toContain(process.pid);
    if (linux) expect((await readdir("/proc")).length).toBeGreaterThan(processes().size);
  });
});
