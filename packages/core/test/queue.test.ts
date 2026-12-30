import { beforeEach, describe, expect, test } from "bun:test";
import {
  Ceilings,
  Clock,
  ceilingOf,
  type Free,
  nodePaths,
  Resources,
  SettingsStore,
  Supervisor,
  silentLogger,
  turnPriority,
  type Waiting,
  type Work,
  type WorkKind,
  writePrivateFile,
} from "@devpit/node-core";
import type { TurnStart, WorkPriority } from "@devpit/protocol";
import { FakeTime } from "./fake-time.ts";
import { tempHome } from "./helpers.ts";

const GB = 1024 ** 3;
const MINUTE = 60_000;

let time: FakeTime;
let free: Free;
let limits: Record<WorkKind, number>;
let supervisor: Supervisor;
/** What was let in, in order, and what was refused. */
let started: string[];
let refused: string[];
let works: Map<string, Work>;
let waits: Map<string, Waiting>;

beforeEach(() => {
  time = new FakeTime();
  free = { availableBytes: 16 * GB, load1: 0 };
  limits = { turn: 2, session: 4, extraction: 1 };
  started = [];
  refused = [];
  works = new Map();
  waits = new Map();
  const total = { cores: 4, totalBytes: 16 * GB };
  supervisor = new Supervisor({
    limit: (kind) => limits[kind],
    resources: new Resources(
      total,
      async () => free,
      () => time.now(),
    ),
    clock: new Clock(time),
  });
});

/** Lets everything already due settle. */
const settle = () => Bun.sleep(1);

async function ask(
  id: string,
  priority: WorkPriority = "agent",
  more: { kind?: WorkKind; size?: number; person?: boolean } = {},
) {
  const { kind = "turn", size = 10, person } = more;
  supervisor
    .place({
      kind,
      id,
      agentId: id,
      priority,
      size,
      ...(person ? { person } : {}),
      onWait: (waiting) => waits.set(id, waiting),
    })
    .then((work) => {
      if (work) works.set(id, work);
      (work ? started : refused).push(id);
    });
  await settle();
}
async function end(id: string) {
  await works.get(id)?.close();
  await settle();
}
async function pass(ms: number) {
  time.advance(ms);
  await settle();
}

describe("what waits to start", () => {
  test("starts by class, then by arrival; each is told once why it waits and behind how many", async () => {
    limits.turn = 1;
    await ask("now");
    await ask("bot", "background");
    await ask("cron", "schedule");
    await ask("a");
    await ask("b");
    await ask("me", "operator");
    expect(started).toEqual(["now"]);
    expect(waits.get("bot")).toEqual({ reason: "limit", ahead: 0 });
    expect(waits.get("b")).toEqual({ reason: "limit", ahead: 1 });
    expect(waits.get("me")).toEqual({ reason: "limit", ahead: 0 });
    for (const id of ["now", "me", "a", "b", "cron"]) await end(id);
    expect(started).toEqual(["now", "me", "a", "b", "cron", "bot"]);
    await end("bot");
    // Nothing waits: nothing is looked at.
    await pass(MINUTE);
    expect(time.waiting).toBe(0);
  });

  test("one refused is told what the computer is short of, and to try again", async () => {
    const told = (kind: WorkKind = "turn") =>
      supervisor.refusal({ kind, id: "x", agentId: "x", priority: "agent", size: 1 });
    limits.turn = 1;
    await ask("now", "operator");
    expect(told()).toEqual({
      code: "limit",
      message: expect.stringMatching(/as many messages at once as it may.*Try again/),
    });
    limits.turn = 9;
    free = { availableBytes: 0, load1: 0 };
    await pass(MINUTE);
    await ask("b");
    expect(told().message).toContain("short of memory");
  });

  test("the log has the figures behind a refusal, whatever it was", async () => {
    const said = (kind: WorkKind = "turn", priority: WorkPriority = "agent") =>
      supervisor.refusalFields({ kind, id: "x", agentId: "x", priority, size: 1 });
    await ask("now");
    expect(said()).toEqual({ reason: "limit", running: 1, max: 2, keptForOperator: 1 });
    await ask("me", "operator");
    expect(said("turn", "operator")).toEqual({ reason: "limit", running: 2, max: 2 });
    // What just started still has its memory to take, so past that minute.
    await pass(MINUTE);
    free = { availableBytes: GB, load1: 9.5 };
    await ask("b", "agent", { kind: "session" });
    // A tenth of the 16 GB, and a quarter over it until it is no longer short.
    expect(said("session")).toEqual({ reason: "memory", freeMb: 1024, floorMb: 2048, load: 9.5 });
    free = { availableBytes: 16 * GB, load1: 0 };
    await pass(MINUTE);
    expect(said("session")).toEqual({ reason: "waited", running: 1, max: 4, keptForOperator: 1 });
    free = { availableBytes: 16 * GB, load1: 0, diskBytes: 0 };
    await ask("c", "agent", { kind: "session" });
    expect(said("session")).toEqual({ reason: "disk" });
  });

  test("agents that write to each other never take the operator's place", async () => {
    for (const id of ["a", "b", "c"]) await ask(id);
    expect(started).toEqual(["a"]);
    await ask("me", "operator");
    expect(started).toEqual(["a", "me"]);
    await end("me");
    expect(started).toEqual(["a", "me"]);
    await end("a");
    expect(started).toEqual(["a", "me", "b"]);
    // A session's place is kept only from 4 on.
    for (const id of ["s1", "s2", "s3", "s4"]) await ask(id, "agent", { kind: "session" });
    expect(started.slice(3)).toEqual(["s1", "s2", "s3"]);
    limits.session = 3;
    await end("s1");
    expect(started.slice(6)).toEqual(["s4"]);
  });

  test("what waited long moves up in the order, never before the operator", async () => {
    limits.turn = 1;
    await ask("now");
    await ask("bot", "background");
    await pass(11 * MINUTE);
    await ask("a");
    await ask("me", "operator");
    for (const id of ["now", "me", "bot"]) await end(id);
    expect(started).toEqual(["now", "me", "bot", "a"]);
  });

  test("memory under the floor stops every start until there is some to spare; nothing is ended", async () => {
    limits.turn = 4;
    // A tenth of 16 GB, and 400 MB held for each start of the last minute.
    free.availableBytes = 1.5 * GB;
    await ask("me", "operator");
    expect(waits.get("me")).toEqual({ reason: "memory", ahead: 0 });
    free.availableBytes = 1.8 * GB;
    await pass(5000);
    expect(started).toEqual([]);
    free.availableBytes = 2.1 * GB;
    await pass(5000);
    expect(started).toEqual(["me"]);
    // Over the floor, but the one just started has not taken its memory yet.
    free.availableBytes = 1.9 * GB;
    await ask("a");
    expect(waits.get("a")?.reason).toBe("memory");
    free.availableBytes = 2.1 * GB;
    await pass(5000);
    expect(started).toEqual(["me"]);
    await pass(MINUTE);
    expect(started).toEqual(["me", "a"]);
  });

  test("two starts at once are counted one after the other, not both against the same memory", async () => {
    limits.turn = 4;
    free.availableBytes = 1.9 * GB;
    await Promise.all([ask("a"), ask("b")]);
    expect(started).toEqual(["a"]);
    expect(waits.get("b")?.reason).toBe("memory");
  });

  test("busy processors hold back nothing, whoever asked and whatever it is", async () => {
    limits = { turn: 9, session: 9, extraction: 9 };
    free.load1 = 400;
    for (const priority of ["agent", "schedule", "background", "operator"] as const)
      for (const kind of ["turn", "session", "extraction"] as const)
        await ask(`${priority} ${kind}`, priority, { kind });
    expect(started).toHaveLength(12);
    expect([waits.size, refused.length]).toEqual([0, 0]);
    expect(supervisor.shortages).toEqual([]);
  });

  test("short of memory still holds back every start, busy processors or not", async () => {
    limits.turn = 4;
    free = { availableBytes: GB, load1: 400 };
    await ask("a");
    await ask("me", "operator");
    expect(started).toEqual([]);
    expect(waits.get("a")).toEqual({ reason: "memory", ahead: 0 });
    expect(supervisor.shortages).toEqual(["memory"]);
    // The load still there, only the memory is back.
    free = { availableBytes: 16 * GB, load1: 400 };
    await pass(5000);
    expect(started).toEqual(["me", "a"]);
  });

  test("with the disk full nothing starts nor waits, the operator's included; what runs goes on", async () => {
    await ask("runs");
    await ask("waits");
    // Busy processors change nothing in that.
    free = { ...free, diskBytes: 50 * 2 ** 20, load1: 400 };
    await ask("mine", "operator");
    expect(started).toEqual(["runs"]);
    expect(refused.toSorted()).toEqual(["mine", "waits"]);
    expect(supervisor.diskFull).toBe(true);
    expect(supervisor.count("turn")).toBe(1);
    free = { ...free, diskBytes: 2 ** 30 };
    await ask("later", "operator");
    expect(started).toEqual(["runs", "later"]);
  });

  test("a full queue refuses the newest of the lowest class, and keeps places for the operator", async () => {
    limits.turn = 1;
    await ask("now");
    for (let i = 0; i < 80; i++) await ask(`a${i}`, i % 2 ? "agent" : "background");
    expect(refused).toEqual([]);
    await ask("late");
    expect(refused).toEqual(["a78"]);
    for (let i = 0; i < 20; i++) await ask(`me${i}`, "operator");
    expect(refused).toEqual(["a78"]);
    await ask("me20", "operator");
    expect(refused).toEqual(["a78", "a76"]);
    // Its size counts too.
    await ask("huge", "operator", { size: 33 * 1024 * 1024 });
    expect(refused.at(-1)).toBe("huge");
  });

  test("a few large turns take no small one's place, whatever its class", async () => {
    limits.turn = 1;
    await ask("now");
    for (let i = 0; i < 60; i++) await ask(`a${i}`, "background", { size: 2000 });
    const size = 14 * 1024 * 1024;
    await ask("doc-agent", "agent", { size });
    for (const id of ["doc1", "doc2"]) await ask(id, "operator", { size });
    expect(refused).toEqual(["doc-agent"]);
    await ask("doc3", "operator", { size });
    expect(refused).toEqual(["doc-agent", "doc3"]);
  });

  test("the owner's messages start before a team person's that waited longer, and those before agents'", async () => {
    limits.turn = 1;
    await ask("now");
    await ask("a");
    await ask("ana", "operator", { person: true });
    await ask("me", "operator");
    // Waiting makes neither of them the owner's.
    await pass(20 * MINUTE);
    for (const id of ["now", "me", "ana", "a"]) await end(id);
    expect(started).toEqual(["now", "me", "ana", "a"]);
  });

  test("the last place is not a team person's, whatever they ask for", async () => {
    await ask("ana", "operator", { person: true });
    await ask("bia", "operator", { person: true });
    expect(started).toEqual(["ana"]);
    await ask("me", "operator");
    expect(started).toEqual(["ana", "me"]);
  });

  test("a queue full of a team's messages refuses one of theirs, never the owner's", async () => {
    limits.turn = 1;
    await ask("now");
    for (let i = 0; i < 100; i++) await ask(`p${i}`, "operator", { person: true });
    expect(refused).toEqual([]);
    await ask("me", "operator");
    expect(refused).toEqual(["p99"]);
    await ask("late", "operator", { person: true });
    expect(refused).toEqual(["p99", "late"]);
  });

  test("the owner's document is not refused for the size of what a team's people or agents have waiting", async () => {
    limits.turn = 1;
    await ask("now");
    const small = { size: 320_000 };
    const doc = { size: 14 * 1024 * 1024 };
    // Waiting first, and coming last.
    await ask("first", "operator", doc);
    for (let i = 0; i < 40; i++) await ask(`p${i}`, "operator", { ...small, person: true });
    for (let i = 0; i < 40; i++) await ask(`a${i}`, "agent", small);
    expect(refused).not.toContain("first");
    await end("now");
    expect(started).toEqual(["now", "first"]);
    for (let i = 0; i < 40; i++) await ask(`q${i}`, "operator", { ...small, person: true });
    await ask("words", "agent");
    await ask("last", "operator", doc);
    expect(refused).not.toContain("last");
    // What takes no room is not refused to make some.
    expect(refused).not.toContain("words");
  });

  test("what may not wait is refused; what is cancelled leaves; a session and a NanoBot wait an hour at most", async () => {
    limits = { turn: 1, session: 1, extraction: 1 };
    await ask("now");
    const no = { kind: "turn", id: "no", agentId: "x", priority: "operator", size: 1 } as const;
    expect(await supervisor.place(no)).toBeUndefined();
    await ask("gone");
    expect(supervisor.leave("turn", "gone")).toBe(true);
    expect(supervisor.leave("turn", "gone")).toBe(false);
    await settle();
    expect(refused).toEqual(["gone"]);
    await ask("s1", "agent", { kind: "session" });
    await ask("s2", "agent", { kind: "session" });
    await ask("bot", "background", { kind: "extraction" });
    await ask("turn");
    expect(supervisor.waiting("agent")).toBe(2);
    await pass(61 * MINUTE);
    expect(refused.toSorted()).toEqual(["bot", "gone", "s2"]);
    expect(supervisor.waiting("agent")).toBe(1);
  });
});

describe("limits", () => {
  test("a computer's ceiling follows its processors and memory, within bounds", () => {
    const of = (cores: number, gb: number) =>
      Object.values(ceilingOf({ cores, totalBytes: gb * GB }));
    expect(of(1, 1)).toEqual([2, 1, 1]);
    expect(of(2, 2)).toEqual([2, 1, 1]);
    expect(of(4, 8)).toEqual([8, 4, 1]);
    expect(of(12, 32)).toEqual([24, 8, 3]);
    expect(of(128, 1024)).toEqual([24, 8, 3]);
  });

  test("the limits are the ones set on the node", async () => {
    const home = await tempHome("dpn-limits-");
    const paths = nodePaths(home.home);
    const settings = new SettingsStore(paths.settings);
    const ceilings = new Ceilings(paths.ceilings, {
      maxSessions: 6,
      maxTurns: 3,
      maxExtractions: 1,
    });
    settings.ceiling = await ceilings.get();
    expect(settings.limits).toEqual({ maxSessions: 6, maxTurns: 3, maxExtractions: 1 });
    await ceilings.set("maxSessions", 40);
    settings.ceiling = await ceilings.get();
    expect(settings.limits.maxSessions).toBe(40);
    await ceilings.set("maxSessions", undefined);
    expect((await ceilings.get()).maxSessions).toBe(6);
    expect(ceilings.set("maxTurns", 65)).rejects.toThrow();
    await home.cleanup();
  });

  test("a limit that cannot be read is the lowest, never the computer's own", async () => {
    const home = await tempHome("dpn-limits-");
    const path = nodePaths(home.home).ceilings;
    const told: unknown[] = [];
    const log = { ...silentLogger, warn: (_: string, more?: unknown) => told.push(more) };
    const own = { maxSessions: 6, maxTurns: 3, maxExtractions: 2 };
    const ceilings = new Ceilings(path, own, log);
    expect(await ceilings.get()).toEqual(own);
    expect(told).toEqual([]);
    await writePrivateFile(path, '{"maxTurns": 2, "maxSessions": 0}');
    const lowest = { maxSessions: 1, maxTurns: 2, maxExtractions: 2 };
    expect(await ceilings.get()).toEqual(lowest);
    expect(await ceilings.get()).toEqual(lowest);
    expect(told).toEqual([{ path, limits: "maxSessions" }]);
    for (const broken of ["{", "[]", "null", '"8"']) {
      await writePrivateFile(path, broken);
      expect(await ceilings.get()).toEqual({ maxSessions: 1, maxTurns: 1, maxExtractions: 1 });
    }
    // Setting one leaves the others as careful as they were, and the file whole.
    await ceilings.set("maxTurns", 3);
    expect(await ceilings.get()).toEqual({ maxSessions: 1, maxTurns: 3, maxExtractions: 1 });
    await home.cleanup();
  });

  test("a turn's class comes from who wrote its input; the cloud may lower it, never raise it", () => {
    const of = (source: string, from?: string, priority?: string) =>
      turnPriority({
        input: { source, text: "x", ...(from ? { from: { kind: from } } : {}) },
        ...(priority ? { priority } : {}),
      } as unknown as TurnStart);
    expect(of("operator")).toBe("operator");
    expect(of("operator", "operator")).toBe("operator");
    // Delegated by an agent in the operator's name.
    expect(of("operator", "agent")).toBe("agent");
    expect(of("report", "session")).toBe("agent");
    expect(of("peer", "agent")).toBe("agent");
    expect(of("schedule")).toBe("schedule");
    expect(of("nanobot")).toBe("background");
    expect(of("operator", "operator", "schedule")).toBe("schedule");
    expect(of("nanobot", "nanobot", "operator")).toBe("background");
    expect(of("peer", "agent", "operator")).toBe("agent");
  });
});
