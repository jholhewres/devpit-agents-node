import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type NodeRuntime, nodePaths, nodeRuntime } from "@devpit/node-core";
import type { CloudToNode, NodeToCloud } from "@devpit/protocol";
import { FakeCloud, until } from "../../../../packages/core/test/fake-cloud.ts";
import { type Plan, say } from "./plan.ts";

/** In the container: everything it writes is here, on a disk in memory of a known size. */
const DATA = "/data";
const BIN = join(DATA, "bin");
export const WORK = join(DATA, "work", "app");
const NODE_HOME = join(DATA, "node");
const PORT = 8787;
const TICKS = 100;
const env = {
  HOME: join(DATA, "home"),
  DEVPIT_NODE_HOME: NODE_HOME,
  PATH: `${BIN}:/usr/bin:/bin`,
  LANG: "C.UTF-8",
};

type Run = {
  pid: number;
  ppid: number;
  name: string;
  args: string;
  state: string;
  cpuMs: number;
  rssBytes: number;
};

/** Every process of the container, from `/proc`. */
export function running(): Run[] {
  const found: Run[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "latin1");
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      found.push({
        pid: Number(entry),
        ppid: Number(rest[1]),
        name: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")),
        args: readFileSync(`/proc/${entry}/cmdline`, "latin1").replaceAll("\0", " ").trim(),
        state: rest[0] ?? "",
        cpuMs: ((Number(rest[11]) + Number(rest[12])) * 1000) / TICKS,
        rssBytes: Number(rest[21]) * 4096,
      });
    } catch {
      // It ended meanwhile.
    }
  }
  return found;
}

const status = (pid: number, field: string) =>
  Number(
    new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(
      readFileSync(`/proc/${pid}/status`, "latin1"),
    )?.[1],
  );

/** Memory that would be free without it: what it shares with others is not its own. */
const ownBytes = (pid: number) =>
  [...readFileSync(`/proc/${pid}/smaps_rollup`, "latin1").matchAll(/^Private_\w+:\s+(\d+)/gm)]
    .map((found) => Number(found[1]) * 1024)
    .reduce((a, b) => a + b, 0);

const round = (value: number, to = 10) => Math.round(value * to) / to;
const mb = (bytes: number) => round(bytes / 1024 / 1024);

export type Measured = {
  seconds: number;
  /** The node's own process. */
  memoryMb: number;
  memoryMaxMb: number;
  cpuPercent: number;
  threads: number;
  openFiles: number;
  /** As the node itself tells it, the worst of the reports in that time. */
  loopP99Ms: number;
  loopMaxMs: number;
  /** tmux's server. */
  tmuxCpuPercent: number;
  /** Each session's `mcp-proxy`, on average. */
  proxyMb: number;
  processes: number;
  /** Commands started a second, by name. */
  commands: Record<string, number>;
  messagesPerSecond: number;
};

type Check = { what: string; ok: boolean; got: string };

/** A node as installed, with a cloud and a CLI made up for the test. */
export class Rig {
  cloud!: FakeCloud;
  private node: ReturnType<typeof Bun.spawn> | undefined;
  private pings: ReturnType<typeof setInterval> | undefined;
  log = "";
  readonly checks: Check[] = [];
  readonly measures: Record<string, Measured | number | string> = {};

  async start(limits: { maxSessions: number; maxTurns: number }): Promise<void> {
    for (const folder of [BIN, WORK, env.HOME]) mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const [name, path] of [
      ["tmux", "/usr/bin/tmux"],
      ["git", "/usr/bin/git"],
      ["claude", "/load/claude"],
    ] as const) {
      // Says it was started, and waits first when told to be slow.
      const slow = `[ -e ${DATA}/slow-${name} ] && sleep 5\n`;
      // A tmux command's name is its first argument, or comes after `-L name -f conf`.
      const say = 'case "$1" in -L) echo "$5";; *) echo "$1";; esac';
      const shim = `#!/bin/sh\n${say} >> ${DATA}/count-${name}\n${slow}exec ${path} "$@"\n`;
      writeFileSync(join(BIN, name), shim, { mode: 0o755 });
    }
    Bun.spawnSync(["/usr/bin/git", "init", "-q", WORK], { env });
    this.openCloud();
    await this.cli("pair", "--cloud", `ws://127.0.0.1:${PORT}/node`, "--name", "load");
    await this.cli("folders", "add", WORK);
    writeFileSync(
      join(NODE_HOME, "limits.json"),
      JSON.stringify({ ...limits, maxExtractions: 5 }),
      {
        mode: 0o600,
      },
    );
    await this.startNode();
  }

  openCloud(): void {
    this.cloud = new FakeCloud({
      port: PORT,
      capabilities: ["queue"],
      pairing: { token: "t".repeat(48), nodeId: "n1", accountId: "acc1" },
    });
    clearInterval(this.pings);
    this.pings = setInterval(() => this.send({ type: "ping", id: "ping" }), 20_000);
  }

  /** Not waited for in place: this process is also the cloud it talks to. */
  private async cli(...args: string[]): Promise<void> {
    const proc = Bun.spawn(["/load/devpit-node", ...args], {
      env,
      stdout: "ignore",
      stderr: "pipe",
    });
    const said = await new Response(proc.stderr).text();
    if ((await proc.exited) !== 0) throw new Error(`devpit-node ${args[0]}: ${said}`);
  }

  async startNode(): Promise<void> {
    const before = this.cloud.messages("hello").length;
    const proc = Bun.spawn(["/load/devpit-node", "run"], { env, stdout: "ignore", stderr: "pipe" });
    this.node = proc;
    void (async () => {
      for await (const chunk of proc.stderr) this.log += new TextDecoder().decode(chunk);
    })();
    await until(() => this.cloud.messages("hello").length > before, 30_000);
    await Bun.sleep(1000);
  }

  get pid(): number {
    return this.node?.pid as number;
  }

  async kill(signal: NodeJS.Signals): Promise<void> {
    this.node?.kill(signal);
    await this.node?.exited;
  }

  check(what: string, ok: boolean, got: unknown): void {
    this.checks.push({ what, ok, got: typeof got === "string" ? got : JSON.stringify(got) });
  }

  send(message: Record<string, unknown>): void {
    this.cloud.send({ v: 1, ...message } as CloudToNode);
  }

  session(id: string, plan: Plan, extra: Record<string, unknown> = {}): void {
    this.send({
      type: "session.start",
      id: `start-${id}`,
      sessionId: id,
      agentId: `agent-${id}`,
      taskId: `task-${id}`,
      folder: WORK,
      brief: say(plan),
      permission: "default",
      ...extra,
    });
  }

  turn(
    id: string,
    plan: Plan,
    source: "operator" | "peer" | "schedule" = "operator",
    extra: Record<string, unknown> = {},
  ): void {
    this.send({
      type: "turn.start",
      turnId: id,
      agent: { id: `agent-${id}`, type: "assistant", name: "Ana", prompt: "Be brief." },
      input: {
        source,
        text: say(plan),
        ...(source === "operator" ? {} : { from: { kind: source === "peer" ? "agent" : source } }),
      },
      ...extra,
    });
  }

  nanobot(id: string): void {
    this.send({
      type: "nanobot.start",
      runId: id,
      nanobot: { id: "bot", name: "Triage" },
      model: "haiku",
      instruction: "Say what matters.",
      fields: [],
      items: [{ subject: "Hello", body: "x".repeat(2000) }],
      answers: [],
    });
  }

  state(id: string): string | undefined {
    return this.cloud.messages("session.state").findLast((m) => m.sessionId === id)?.state;
  }

  done(id: string): Extract<NodeToCloud, { type: "turn.done" }> | undefined {
    return this.cloud.messages("turn.done").find((m) => m.turnId === id);
  }

  /** The text a turn streamed, as the cloud has it. */
  streamedOf(id: string): string {
    return this.cloud
      .messages("turn.event")
      .filter((m) => m.turnId === id)
      .sort((a, b) => a.seq - b.seq)
      .map((m) => (m.event.kind === "text_delta" ? m.event.text : ""))
      .join("");
  }

  /** When something came from the node, for how long it took. */
  async took(check: () => boolean, timeoutMs: number): Promise<number> {
    const from = performance.now();
    await until(check, timeoutMs, 5);
    return Math.round(performance.now() - from);
  }

  /** What was started so far, as `tmux capture-pane` or `git config`. */
  private commands(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const name of ["tmux", "git", "claude"]) {
      let said = "";
      try {
        said = readFileSync(`${DATA}/count-${name}`, "latin1");
      } catch {}
      for (const line of said.split("\n").filter(Boolean))
        counts.set(`${name} ${line}`, (counts.get(`${name} ${line}`) ?? 0) + 1);
    }
    return counts;
  }

  /** What the node says of itself, from the file `devpit-node status` reads. */
  runtime(): NodeRuntime | undefined {
    try {
      const said = JSON.parse(readFileSync(nodePaths(NODE_HOME).state, "utf8"));
      return nodeRuntime.safeParse(said.runtime).data;
    } catch {
      return undefined;
    }
  }

  /** What the node costs while `seconds` pass; over a minute, so it reports its own delay. */
  async measure(name: string, seconds: number): Promise<Measured> {
    const look = () => {
      const all = running();
      return {
        node: all.find((p) => p.pid === this.pid),
        tmux: all.find((p) => p.name.startsWith("tmux: server")),
        proxies: all.filter((p) => p.args.includes("mcp-proxy")),
        count: all.length,
      };
    };
    const [before, counted, said, from] = [
      look(),
      this.commands(),
      this.cloud.received.length,
      performance.now(),
    ];
    const loops: NodeRuntime["loopDelayMs"][] = [];
    const memory: number[] = [];
    const processes: number[] = [];
    while (performance.now() - from < seconds * 1000) {
      const now = look();
      memory.push(now.node?.rssBytes ?? 0);
      processes.push(now.count);
      const delay = this.runtime()?.loopDelayMs;
      if (delay) loops.push(delay);
      await Bun.sleep(1000);
    }
    const [end, countedNow] = [look(), this.commands()];
    const passed = performance.now() - from;
    const percent = (a?: Run, b?: Run) =>
      round((((b?.cpuMs ?? 0) - (a?.cpuMs ?? 0)) / passed) * 100, 100);
    const measured: Measured = {
      seconds: Math.round(passed / 1000),
      memoryMb: mb(memory.reduce((a, b) => a + b, 0) / memory.length),
      memoryMaxMb: mb(Math.max(...memory)),
      cpuPercent: percent(before.node, end.node),
      threads: status(this.pid, "Threads"),
      openFiles: readdirSync(`/proc/${this.pid}/fd`).length,
      loopP99Ms: Math.max(0, ...loops.map((l) => l.p99)),
      loopMaxMs: Math.max(0, ...loops.map((l) => l.max)),
      tmuxCpuPercent: percent(before.tmux, end.tmux),
      proxyMb: end.proxies.length
        ? mb(end.proxies.reduce((sum, p) => sum + ownBytes(p.pid), 0) / end.proxies.length)
        : 0,
      processes: Math.max(...processes),
      commands: Object.fromEntries(
        [...countedNow]
          .map(([name, count]) => [name, count - (counted.get(name) ?? 0)] as const)
          .filter(([, count]) => count > 0)
          .map(([name, count]) => [name, round(count / (passed / 1000), 100)]),
      ),
      messagesPerSecond: round((this.cloud.received.length - said) / (passed / 1000)),
    };
    this.measures[name] = measured;
    this.check(`${name}: the node said how late its timers ran`, loops.length > 0, loops.length);
    return measured;
  }
}
