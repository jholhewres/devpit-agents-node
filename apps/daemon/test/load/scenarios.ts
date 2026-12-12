import { rmSync, writeFileSync } from "node:fs";
import { until } from "../../../../packages/core/test/fake-cloud.ts";
import { type Plan, streamed } from "./plan.ts";
import { type Measured, type Rig, running } from "./rig.ts";

const MINUTE = 60_000;
const ids = (prefix: string, count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => `${prefix}${i + from}`);
/** A session at work: a tool every 5 s, with some output each time. */
const working = (minutes: number): Plan => ({ pieces: minutes * 12, size: 1600, every: 5000 });
/** An answer of a few seconds. */
const short: Plan = { pieces: 50, size: 40, every: 60 };

const started = (rig: Rig, sessions: string[]) =>
  until(
    () => sessions.every((id) => !["starting", undefined].includes(rig.state(id))),
    10 * MINUTE,
  );
const claudes = () => running().filter((p) => p.args.startsWith("/load/claude") && p.state !== "Z");
const proxies = () => running().filter((p) => p.args.includes("mcp-proxy") && p.state !== "Z");

/** Whether each turn came back whole, in its pieces and at its end. */
function answered(rig: Rig, turns: string[], plan: Plan): void {
  const whole = streamed(plan).join("");
  const ended = turns.map((id) => rig.done(id));
  const ok = ended.filter((m) => m?.status === "ok" && m.result === whole).length;
  rig.check("every answer arrives whole", ok === turns.length, `${ok} of ${turns.length}`);
  const pieces = turns.filter((id) => rig.streamedOf(id) === whole).length;
  rig.check("every piece arrives, once and in order", pieces === turns.length, `${pieces}`);
}

function noneFailed(rig: Rig): void {
  const errors = rig.cloud.messages("error").map((m) => m.code);
  rig.check("nothing is refused", errors.length === 0, errors);
  const ended = rig.cloud.messages("session.ended").filter((m) => m.reason !== "stopped");
  rig.check(
    "no session ends by itself",
    ended.length === 0,
    ended.map((m) => m.reason),
  );
}

function budget(rig: Rig, m: Measured, most: { mb: number; cpu: number; p99: number }): void {
  rig.check(`memory under ${most.mb} MB`, m.memoryMaxMb <= most.mb, m.memoryMaxMb);
  rig.check(`CPU under ${most.cpu}% of a core`, m.cpuPercent <= most.cpu, m.cpuPercent);
  rig.check(`loop delay p99 under ${most.p99} ms`, m.loopP99Ms <= most.p99, m.loopP99Ms);
}

type Scenario = { about: string; minutes: number; run: (rig: Rig) => Promise<void> };
const ROOM = { maxSessions: 24, maxTurns: 12 };

export const SCENARIOS: Record<string, Scenario> = {
  idle: {
    about: "Paired, nothing to do",
    minutes: 5,
    run: async (rig) => {
      await rig.start(ROOM);
      await Bun.sleep(20_000);
      const m = await rig.measure("idle", 130);
      budget(rig, m, { mb: 80, cpu: 0.5, p99: 50 });
    },
  },

  mixed: {
    about: "20 sessions at work, 10 schedules and 5 NanoBots a minute",
    minutes: 15,
    run: async (rig) => {
      await rig.start(ROOM);
      const sessions = ids("s", 20);
      for (const id of sessions) rig.session(id, working(20));
      await started(rig, sessions);
      const turns: string[] = [];
      const bots: string[] = [];
      let round = 0;
      const ask = () => {
        round++;
        for (const id of ids(`r${round}t`, 10)) {
          turns.push(id);
          rig.turn(id, short, "schedule");
        }
        for (const id of ids(`r${round}b`, 5)) {
          bots.push(id);
          rig.nanobot(id);
        }
      };
      ask();
      const timer = setInterval(ask, MINUTE);
      const m = await rig.measure("20 sessions, 10 schedules, 5 NanoBots", 185);
      clearInterval(timer);
      budget(rig, m, { mb: 200, cpu: 10, p99: 50 });
      rig.check("each session's proxy under 5 MB", m.proxyMb > 0 && m.proxyMb <= 5, m.proxyMb);
      const runs = () => rig.cloud.messages("nanobot.done");
      await until(
        () => turns.every((id) => rig.done(id)) && runs().length === bots.length,
        3 * MINUTE,
      );
      answered(rig, turns, short);
      const bad = runs().filter((r) => r.status !== "ok");
      rig.check(
        "every NanoBot answers",
        bad.length === 0,
        bad.map((r) => r.error?.code),
      );
      noneFailed(rig);
      rig.check("every session still works", claudes().length === 20, claudes().length);
    },
  },

  fifty: {
    about: "49 sessions of agents at once and one of the operator, with room for 24",
    minutes: 20,
    run: async (rig) => {
      await rig.start(ROOM);
      const agents = ids("s", 49);
      const sessions = [...agents, "mine"];
      for (const id of agents) rig.session(id, working(20));
      const up = () => sessions.filter((id) => !["starting", undefined].includes(rig.state(id)));
      // The last place is the operator's.
      await until(() => up().length >= 23, 10 * MINUTE);
      await Bun.sleep(10_000);
      rig.check("agents leave the operator a place", up().length === 23, up().length);
      const asked = Date.now();
      rig.session("mine", working(20), { priority: "operator" });
      await until(() => up().includes("mine"), 2 * MINUTE);
      rig.measures["the operator's session at work (ms)"] = Date.now() - asked;
      const m = await rig.measure("24 sessions and 26 waiting", 65);
      budget(rig, m, { mb: 200, cpu: 10, p99: 50 });
      rig.check("no more run than there is room for", up().length === 24, up().length);
      const waiting = rig.cloud.messages("node.health").at(-1)?.runtime?.queue.agent;
      rig.check("the node says how many wait", waiting === 26, waiting);
      // As each is closed the next one starts.
      const closed = new Set<string>();
      while (closed.size < 27) {
        const next = up().find((id) => !closed.has(id));
        if (next) {
          closed.add(next);
          rig.send({ type: "session.stop", sessionId: next });
        }
        await Bun.sleep(2000);
      }
      await until(() => up().length === 50, 8 * MINUTE);
      rig.check("every one of them had its turn", true, "50");
      noneFailed(rig);
    },
  },
  streams: {
    about: "10 answers streaming at once",
    minutes: 5,
    run: async (rig) => {
      await rig.start(ROOM);
      const plan: Plan = { pieces: 6000, size: 40, every: 10, tool: 1000 };
      const turns = ids("t", 10);
      for (const id of turns) rig.turn(id, plan);
      await until(() => turns.every((id) => rig.streamedOf(id) !== ""), 2 * MINUTE);
      const m = await rig.measure("10 streams", 62);
      budget(rig, m, { mb: 200, cpu: 25, p99: 50 });
      await until(() => turns.every((id) => rig.done(id)), 2 * MINUTE);
      answered(rig, turns, plan);
      noneFailed(rig);
    },
  },

  tmux: {
    about: "tmux stops answering for a minute",
    minutes: 8,
    run: async (rig) => {
      await rig.start(ROOM);
      const sessions = ids("s", 5);
      for (const id of sessions) rig.session(id, { pieces: 3, size: 200, every: 1000 });
      await until(() => sessions.every((id) => rig.state(id) === "idle"), 5 * MINUTE);
      const server = running().find((p) => p.name.startsWith("tmux: server"));
      process.kill(server?.pid as number, "SIGSTOP");
      const text = "[[pieces=2 size=100 every=100]] typed meanwhile";
      rig.send({ type: "session.send", sessionId: "s1", kind: "operator", text });
      rig.turn("meanwhile", short);
      const m = await rig.measure("tmux stopped", 65);
      budget(rig, m, { mb: 200, cpu: 10, p99: 50 });
      rig.check(
        "a turn runs meanwhile",
        rig.done("meanwhile")?.status === "ok",
        rig.done("meanwhile")?.status,
      );
      const pressure = rig.cloud.messages("node.health").at(-1)?.runtime?.pressure;
      rig.check(
        "the node says tmux does not answer",
        pressure?.includes("tmux") === true,
        pressure,
      );
      process.kill(server?.pid as number, "SIGCONT");
      const before = rig.cloud.messages("session.state").length;
      const back = () =>
        rig.cloud
          .messages("session.state")
          .slice(before)
          .some((s) => s.sessionId === "s1" && s.state === "idle");
      const took = await rig.took(back, MINUTE);
      rig.check("what was sent meanwhile is done once it is back", true, `${took} ms`);
      noneFailed(rig);
    },
  },

  git: {
    about: "git takes 5 s to answer",
    minutes: 5,
    run: async (rig) => {
      await rig.start(ROOM);
      const first = async (id: string) => {
        rig.turn(id, short, "operator", {
          project: { id: "p1", name: "App", folder: "/data/work/app" },
        });
        return rig.took(() => rig.streamedOf(id) !== "", MINUTE);
      };
      await first("warm");
      const usual = await first("usual");
      writeFileSync("/data/slow-git", "");
      for (const id of ids("q", 4))
        rig.send({ type: "repo.query", queryId: id, folder: "/data/work/app" });
      await Bun.sleep(200);
      const slow = await first("slow");
      rig.measures["first words, git as usual (ms)"] = usual;
      rig.measures["first words, git slow (ms)"] = slow;
      rig.check(
        "a turn starts as fast as without it",
        slow < usual + 500,
        `${usual} ms, then ${slow} ms`,
      );
    },
  },

  disk: {
    about: "The disk fills up",
    minutes: 8,
    run: async (rig) => {
      await rig.start(ROOM);
      rig.session("s1", { pieces: 60, size: 400, every: 2000 });
      await started(rig, ["s1"]);
      Bun.spawnSync([
        "sh",
        "-c",
        "dd if=/dev/zero of=/data/full bs=1M count=$(($(df -m --output=avail /data | tail -1) - 100)) 2>/dev/null",
      ]);
      // Looked at again with each report of health.
      await until(
        () =>
          rig.cloud.messages("node.health").at(-1)?.runtime?.pressure?.includes("disk") === true,
        2 * MINUTE,
      );
      rig.turn("t1", short);
      rig.session("s2", short);
      rig.nanobot("b1");
      await until(() => rig.done("t1") !== undefined, MINUTE);
      rig.check(
        "a turn is refused, and why",
        rig.done("t1")?.error?.code === "disk_full",
        rig.done("t1")?.error?.code,
      );
      await until(() => rig.cloud.messages("nanobot.done").length > 0, MINUTE);
      const bot = rig.cloud.messages("nanobot.done")[0]?.error?.code;
      rig.check("a NanoBot too", bot === "disk_full", bot);
      const refused = () => rig.cloud.messages("error").find((m) => m.re === "start-s2")?.code;
      await until(() => refused() !== undefined, MINUTE).catch(() => {});
      rig.check(
        "and a session",
        refused() === "disk_full",
        refused() ?? rig.state("s2") ?? "nothing",
      );
      await until(() => rig.state("s1") === "idle", 3 * MINUTE);
      rig.check("what ran goes on to its end", true, "idle");
      rmSync("/data/full");
      await until(
        () =>
          rig.cloud.messages("node.health").at(-1)?.runtime?.pressure?.includes("disk") !== true,
        2 * MINUTE,
      );
      rig.turn("t2", short);
      await until(() => rig.done("t2") !== undefined, MINUTE);
      rig.check(
        "with room again, work starts",
        rig.done("t2")?.status === "ok",
        rig.done("t2")?.status,
      );
    },
  },

  offline: {
    about: "The cloud goes away for 90 s with work going on",
    minutes: 8,
    run: async (rig) => {
      await rig.start(ROOM);
      const sessions = ids("s", 5);
      // Done while nobody is there to hear it.
      for (const id of sessions) rig.session(id, working(1));
      await started(rig, sessions);
      const turns = ids("t", 4);
      for (const id of turns) rig.turn(id, { pieces: 6000, size: 40, every: 100, tool: 100 });
      await until(() => turns.every((id) => rig.streamedOf(id) !== ""), MINUTE);
      const before = claudes().length;
      rig.check("sessions and turns were at work", before === 9, before);
      rig.cloud.stop();
      // Nobody reads their answers any more: the cloud counts them as lost and asks again.
      const ended = await rig.took(() => claudes().length === 5, MINUTE);
      rig.measures["turns ended after (ms)"] = ended;
      let most = 0;
      for (let i = 0; i < 90; i++) {
        most = Math.max(most, running().find((p) => p.pid === rig.pid)?.rssBytes ?? 0);
        await Bun.sleep(1000);
      }
      rig.openCloud();
      const took = await rig.took(() => rig.cloud.messages("hello").length > 0, 2 * MINUTE);
      const mb = Math.round(most / 1024 / 1024);
      rig.measures["memory while offline, at most (MB)"] = mb;
      rig.measures["back after (ms)"] = took;
      rig.check("memory under 200 MB meanwhile", mb < 200, `${mb} MB`);
      rig.check("its sessions went on", claudes().length === 5, claudes().length);
      const told = () =>
        new Set(
          rig.cloud
            .messages("session.state")
            .flatMap((m) => (m.state === "idle" ? [m.sessionId] : [])),
        ).size;
      await until(() => told() === 5, 30_000).catch(() => {});
      rig.check("what each session came to meanwhile is told", told() === 5, told());
      rig.turn("again", short);
      await until(() => rig.done("again") !== undefined, MINUTE);
      const whole = streamed(short).join("");
      rig.check(
        "a turn asked for again is answered whole",
        rig.done("again")?.result === whole,
        rig.done("again")?.status,
      );
      rig.check("one connection was enough", rig.cloud.connections === 1, rig.cloud.connections);
      noneFailed(rig);
    },
  },

  kill: {
    about: "kill -9 on the node with sessions and turns, then a new one",
    minutes: 6,
    run: async (rig) => {
      await rig.start(ROOM);
      const sessions = ids("s", 5);
      for (const id of sessions) rig.session(id, working(1));
      await started(rig, sessions);
      const turns = ids("t", 3);
      for (const id of turns) rig.turn(id, { pieces: 6000, size: 40, every: 100 });
      rig.nanobot("b1");
      // Well into their work: one killed as it types a message is another case.
      await Bun.sleep(3000);
      await until(() => turns.every((id) => rig.streamedOf(id) !== ""), MINUTE);
      rig.check("5 sessions and 3 turns run", claudes().length >= 8, claudes().length);
      await rig.kill("SIGKILL");
      const before = rig.cloud.received.length;
      await rig.startNode();
      const told = () =>
        new Set(
          rig.cloud.received
            .slice(before)
            .flatMap(({ message: m }) => (m.type === "session.state" ? [m.sessionId] : [])),
        ).size;
      await until(() => told() === 5, 30_000);
      rig.check(
        "the sessions are back",
        claudes().length === 5,
        `${told()} told, ${claudes().length} run`,
      );
      const ended = () =>
        rig.cloud.received
          .slice(before)
          .filter(({ message: m }) => m.type === "session.state" && m.state === "idle").length;
      await until(() => ended() >= 5, 3 * MINUTE);
      rig.check("they end their work, and the new node hears it", true, `${ended()} idle`);
      for (const id of sessions) rig.send({ type: "session.stop", sessionId: id });
      await until(() => rig.cloud.messages("session.ended").length === 5, MINUTE);
      await Bun.sleep(1000);
      const left = [...claudes(), ...proxies()].map((p) => p.args.slice(0, 80));
      rig.check("closed, they leave no process", left.length === 0, left);
    },
  },

  burst: {
    about: "10 schedules and 10 agents at once with room for 4, then the operator",
    minutes: 5,
    run: async (rig) => {
      await rig.start({ maxSessions: 4, maxTurns: 4 });
      for (const id of ids("w", 10)) rig.turn(id, short, "schedule");
      for (const id of ids("a", 10)) rig.turn(id, short, "peer");
      await until(
        () => rig.cloud.messages("turn.event").some((m) => m.event.kind === "text_delta"),
        MINUTE,
      );
      rig.turn("mine", short);
      const took = await rig.took(() => rig.streamedOf("mine") !== "", MINUTE);
      rig.measures["the operator's first words (ms)"] = took;
      rig.check("the operator's turn starts at once", took < 3000, `${took} ms`);
      const all = [...ids("w", 10), ...ids("a", 10)];
      await until(() => all.every((id) => rig.done(id)), 4 * MINUTE);
      const order = rig.cloud.messages("turn.done").map((m) => m.turnId);
      const last = order.filter((id) => id !== "mine").slice(-5);
      rig.check(
        "what agents ask goes before schedules",
        last.every((id) => id.startsWith("w")),
        order,
      );
      answered(rig, all, short);
    },
  },

  idleclose: {
    about: "Idle sessions are closed at their limit",
    minutes: 12,
    run: async (rig) => {
      await rig.start(ROOM);
      const sessions = ids("s", 3);
      for (const id of sessions)
        rig.session(id, { pieces: 1, size: 20, every: 100 }, { limits: { idleMinutes: 5 } });
      await until(() => sessions.every((id) => rig.state(id) === "idle"), 2 * MINUTE);
      const took = await rig.took(
        () => rig.cloud.messages("session.ended").length === 3,
        8 * MINUTE,
      );
      const reasons = rig.cloud.messages("session.ended").map((m) => m.reason);
      rig.check(
        "closed as idle",
        reasons.every((r) => r === "idle"),
        reasons,
      );
      rig.check(
        "after 5 minutes",
        took > 4.5 * MINUTE && took < 6.5 * MINUTE,
        `${Math.round(took / 1000)} s`,
      );
      await Bun.sleep(1000);
      const left = [...claudes(), ...proxies()];
      rig.check(
        "no process is left",
        left.length === 0,
        left.map((p) => p.args.slice(0, 80)),
      );
    },
  },

  soak: {
    about: "The work of 24 hours, one after the other",
    minutes: 45,
    run: async (rig) => {
      await rig.start(ROOM);
      const memory: number[] = [];
      const files: number[] = [];
      for (let hour = 1; hour <= 24; hour++) {
        const turns = ids(`h${hour}t`, 6);
        const bots = ids(`h${hour}b`, 4);
        const session = `h${hour}s`;
        rig.session(session, { pieces: 10, size: 2000, every: 100 });
        for (const id of turns)
          rig.turn(id, { pieces: 100, size: 100, every: 10, tool: 20 }, "schedule");
        for (const id of bots) rig.nanobot(id);
        await until(() => rig.state(session) === "idle", 5 * MINUTE);
        rig.send({ type: "session.stop", sessionId: session });
        await until(
          () =>
            turns.every((id) => rig.done(id)) &&
            rig.cloud.messages("nanobot.done").length === 4 * hour &&
            rig.cloud.messages("session.ended").length === hour,
          5 * MINUTE,
        );
        await Bun.sleep(2000);
        const node = running().find((p) => p.pid === rig.pid);
        memory.push(Math.round((node?.rssBytes ?? 0) / 1024 / 102.4) / 10);
        files.push(
          Array.from(new Bun.Glob("*").scanSync({ cwd: `/proc/${rig.pid}/fd`, onlyFiles: false }))
            .length,
        );
      }
      rig.measures["memory after each hour (MB)"] = memory.join(" ");
      rig.measures["open files after each hour"] = files.join(" ");
      // The heap settles in the first hours: the last ones against those after it settled.
      const mean = (of: number[]) => of.reduce((a, b) => a + b, 0) / of.length;
      const [early, late] = [mean(memory.slice(4, 8)), mean(memory.slice(-4))];
      rig.check(
        "memory does not grow",
        late <= early * 1.05,
        `${early.toFixed(1)} MB, then ${late.toFixed(1)} MB`,
      );
      rig.check("open files do not grow", (files.at(-1) ?? 0) <= (files[4] ?? 0) + 2, files);
      const left = [...claudes(), ...proxies()];
      rig.check(
        "no process is left",
        left.length === 0,
        left.map((p) => p.args.slice(0, 80)),
      );
      noneFailed(rig);
    },
  },

  /** For every change: short, and strict on what does not depend on the machine. */
  ci: {
    about: "5 sessions and 2 answers streaming",
    minutes: 5,
    run: async (rig) => {
      await rig.start(ROOM);
      const sessions = ids("s", 5);
      for (const id of sessions) rig.session(id, working(10));
      await started(rig, sessions);
      const plan: Plan = { pieces: 3000, size: 60, every: 20, tool: 500 };
      const turns = ids("t", 2);
      for (const id of turns) rig.turn(id, plan);
      const m = await rig.measure("5 sessions, 2 streams", 62);
      budget(rig, m, { mb: 120, cpu: 40, p99: 250 });
      const commands = Object.values(m.commands).reduce((a, b) => a + b, 0);
      rig.check("few commands", commands <= 3, m.commands);
      rig.check("no process more than expected", m.processes <= 45, m.processes);
      await until(() => turns.every((id) => rig.done(id)), 2 * MINUTE);
      answered(rig, turns, plan);
      noneFailed(rig);
    },
  },
};
