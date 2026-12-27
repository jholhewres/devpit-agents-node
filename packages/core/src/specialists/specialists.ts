import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type CloudToNode,
  type NodeToCloud,
  PROTOCOL_MAJOR,
  SPECIALISTS,
  type SpecialistDone,
  type SpecialistInstall,
  type SpecialistMissing,
  type SpecialistPackage,
  type SpecialistPlatform,
  type SpecialistRuntime,
  type SpecialistStart,
  specialistDone,
  specialistPlatform,
} from "@devpit/protocol";
import { ACCOUNT_VAR } from "../claude/commands.ts";
import { claudeMissing } from "../claude/missing.ts";
import { type ClaudeProfiles, loginFor } from "../claude/profiles.ts";
import type { Alarm, Clock } from "../clock.ts";
import { ProfileUnavailable } from "../engine.ts";
import { childEnv } from "../env.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { privateDir, readJson, writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { DevpitNode } from "../node.ts";
import { nameOf, rootOf } from "../processes.ts";
import { freeNow } from "../resources.ts";
import type { Supervisor, Work } from "../supervisor.ts";
import { programOf } from "../windows/programs.ts";
import type { SpecialistAdmission } from "./admission.ts";
import { type AttackRun, attack, attackSettings, proveSandbox } from "./attack.ts";
import type { Devflow } from "./devflow.ts";
import { partsOf } from "./parts.ts";
import { copyProject, type Runner, repositoryProblem, runnerOf } from "./project.ts";
import type { Sandboxes } from "./sandbox.ts";
import { SpecialistRefused } from "./signed.ts";
import type { SpecialistStore } from "./store.ts";

/** The most a run's tests and devflow may hold on disk, and what they leave free. */
const MOST_DISK = 2 * 1024 ** 3;
const LEAST_FREE = 1024 ** 3;
const DISK_MS = 1000;
const WEIGH_MS = 20_000;
/** Projects whose parts are looked at or wait to be, at once. */
const MOST_LOOKS = 4;
const REMOVE_MS = 5 * 60_000;
/** Looks in a row that find a folder closed before the run is ended: a test may close one for a moment. */
const CLOSED_LOOKS = 3;
/** Reports kept, newest first. */
const KEPT_REPORTS = 20;
const DONE = "done.json";
const PIDS = "pids.json";
/** Beside it, where the Docker of its containers listens. */
const DOCKER_AT = "docker.json";
/** When containers Docker did not answer for are looked at again. */
const AGAIN_MS = 5 * 60_000;

/** This computer, as packages name it; undefined for one nothing is made for. */
export function specialistPlatformOf(
  os: string = process.platform,
  arch: string = process.arch,
): SpecialistPlatform | undefined {
  return specialistPlatform.safeParse(`${os}-${arch}`).data;
}

export type SpecialistsOptions = {
  node: DevpitNode;
  store: SpecialistStore;
  admission: SpecialistAdmission;
  devflow: Devflow;
  sandboxes: Sandboxes;
  supervisor: Supervisor;
  clock: Clock;
  /** Where each run keeps its copy of the project while it runs: the node's alone. */
  runDir: string;
  /** Where reports are kept. */
  reportsDir: string;
  claudeBin: () => string | undefined;
  profiles?: Pick<ClaudeProfiles, "choose">;
  env?: Record<string, string | undefined>;
  exec?: Exec;
  logger?: Logger;
  /** The most a run may hold on disk (tests). */
  mostDisk?: number;
};

type Order<T extends CloudToNode["type"]> = Extract<CloudToNode, { type: T }>;
type Ended = Pick<SpecialistDone, "status" | "error" | "counts" | "findings" | "commit" | "report">;
type Run = {
  /** Known before its last check, so a withdrawal that comes after it ends the run. */
  pkg?: SpecialistPackage;
  /** Its click was used: how it ends is kept, and it is not run again. */
  begun?: boolean;
  work?: Work;
  stopped?: "cancelled" | "timeout" | "disk" | "disk_hidden" | "specialist_withdrawn" | "closing";
  weighing?: boolean;
  /** Looks in a row that found a folder closed. */
  closed?: number;
  /** Its own folder, once it has one. */
  dir?: string;
  /** The devflow processes it started: their containers are named after them. */
  pids: number[];
};

/** The system's own programs: they go where a path is too long or a name is no text. */
const TOOLS = { PATH: "/usr/bin:/bin", LC_ALL: "C" };

/** Whether what a folder holds takes more of the disk than `most`, or is closed to its owner. */
async function weight(dir: string, most: number, run: Exec): Promise<"fits" | "over" | "hidden"> {
  const du = await run(["du", "-sk", "--", dir], { env: TOOLS, timeoutMs: WEIGH_MS }).catch(
    () => undefined,
  );
  if (!du) return "hidden";
  const size = Number.parseInt(du.stdout, 10) * 1024;
  // Too much to count in that time is too much.
  if (du.timedOut || du.truncated || size > most) return "over";
  // What is gone while it is counted is said too, and is no matter; so is what is not there yet.
  const unread = du.stderr
    .split("\n")
    .some((line) => line && !/No such file or directory$/.test(line));
  return unread || (Number.isNaN(size) && !du.stderr) ? "hidden" : "fits";
}

/** Deletes a folder, what was closed to its owner in it too. Links are never followed. */
async function removeAll(dir: string, run: Exec): Promise<void> {
  const plain = await rm(dir, { recursive: true, force: true }).catch((error: Error) => error);
  if (!plain) return;
  await run(["chmod", "-R", "u+rwx", "--", dir], { env: TOOLS, timeoutMs: REMOVE_MS });
  const { code } = await run(["rm", "-rf", "--", dir], { env: TOOLS, timeoutMs: REMOVE_MS });
  if (code !== 0) throw plain;
}

const refusal = (error: unknown): { code: string; message: string } | undefined =>
  error instanceof SpecialistRefused || error instanceof ProfileUnavailable
    ? { code: error.code, message: error.message }
    : undefined;
const missing = (code: string, message: string): SpecialistMissing => ({ code, message });
const STOPS = {
  timeout: "It took longer than this Specialist may.",
  disk: "It used more of the disk than a Specialist may.",
  disk_hidden: "What its tests wrote could not be measured: one may have closed a folder.",
  specialist_withdrawn: "devpit withdrew this version while it ran.",
};

/**
 * Specialists on this computer: installs what the operator clicked for, and
 * attacks a copy of their project in an isolated environment. The project itself
 * is only read; nothing of it is logged.
 */
export class Specialists {
  private readonly runs = new Map<string, Run>();
  private readonly log: Logger;
  private readonly exec: Exec;
  /** Installs, one at a time. */
  private installing: Promise<void> = Promise.resolve();
  /** Looks at what a project holds, one at a time. */
  private looking: Promise<unknown> = Promise.resolve();
  private readonly looks = new Map<string, ReturnType<typeof partsOf>>();
  private closed = false;
  /** The next node cleans what is left: this one is going. */
  private leaving = false;
  private again: Alarm | undefined;

  constructor(private readonly options: SpecialistsOptions) {
    this.log = options.logger ?? silentLogger;
    this.exec = options.exec ?? defaultExec;
    const { node } = options;
    node.on("specialist.install", (order) => {
      this.installing = this.installing.then(() => this.install(order));
      return this.installing;
    });
    node.on("specialist.withdraw", (order) => this.withdraw(order));
    node.on("specialist.check", (order) => this.check(order));
    node.on("specialist.start", (order) => this.start(order));
    node.on("specialist.cancel", ({ runId }) => this.stop(runId, "cancelled"));
    node.onWelcome(() => void this.tell().catch(() => {}));
  }

  private send<T extends NodeToCloud["type"]>(
    type: T,
    body: Omit<Extract<NodeToCloud, { type: T }>, "v" | "type">,
  ): void {
    this.options.node.send({ v: PROTOCOL_MAJOR, type, ...body } as NodeToCloud);
  }

  /**
   * Ends what a node that died left: its containers and its copies. Once its
   * processes are gone; again later while Docker does not answer.
   */
  async clean(): Promise<void> {
    const { runDir } = this.options;
    for (const name of await readdir(runDir).catch(() => [])) {
      const dir = join(runDir, name);
      if ([...this.runs.values()].some((run) => run.dir === dir)) continue;
      const pids = await readJson(join(dir, PIDS)).catch(() => undefined);
      const left = Array.isArray(pids) ? pids.filter((pid) => Number.isSafeInteger(pid)) : [];
      // The operator's own devflow may have the pid now, and names its containers the same.
      const theirs = left.some((pid) => rootOf(pid) && ["", "devflow"].includes(nameOf(pid)));
      if (theirs) this.cleanLater();
      else await this.clear(dir, left);
    }
  }

  /**
   * Ends a run's containers, then deletes its copy. While Docker does not answer
   * nothing is deleted: a test that still runs could lead it out of the copy.
   */
  private async clear(dir: string, pids: number[]): Promise<void> {
    const at = await readJson(join(dir, DOCKER_AT)).catch(() => undefined);
    const host = typeof at === "string" && at.startsWith("unix://") ? at : undefined;
    for (const pid of pids)
      if (!(await this.options.sandboxes.sweep(pid, host))) {
        this.log.warn("a specialist's containers may still run: Docker does not answer");
        return this.cleanLater();
      }
    await removeAll(dir, this.exec).catch((error: Error) => {
      this.log.error("could not delete a specialist's copy", { dir, error: error.message });
      this.cleanLater();
    });
  }

  private cleanLater(): void {
    this.again ??= this.options.clock.after(AGAIN_MS, () => {
      this.again = undefined;
      if (!this.leaving) void this.clean().catch(() => {});
    });
  }

  /** Stops a run that fills the disk: what a test writes in its copy is on this computer's. */
  private async weigh(runId: string, dir: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run || run.weighing) return;
    run.weighing = true;
    try {
      const { diskBytes = LEAST_FREE } = await freeNow(dir);
      // Before the rest, which a test can make slow.
      if (diskBytes < LEAST_FREE) return await this.stop(runId, "disk");
      const most = this.options.mostDisk ?? MOST_DISK;
      const found = await weight(join(dir, "cache"), most, this.exec);
      run.closed = found === "hidden" ? (run.closed ?? 0) + 1 : 0;
      if (found === "over") await this.stop(runId, "disk");
      else if (run.closed >= CLOSED_LOOKS) await this.stop(runId, "disk_hidden");
    } finally {
      run.weighing = false;
    }
  }

  async tell(): Promise<void> {
    if (!this.options.node.cloudCan(SPECIALISTS)) return;
    const [list, sandbox] = await Promise.all([
      this.options.store.list(),
      this.options.sandboxes.find(),
    ]);
    this.send("specialist.state", {
      specialists: list.map(({ id, version }) => ({ id, version })),
      ...("at" in sandbox ? { sandbox: "docker" } : { sandbox: null, missing: sandbox }),
    });
  }

  private async install(order: SpecialistInstall): Promise<void> {
    const { admission, devflow, sandboxes, store } = this.options;
    const { id, version, install, runtimes } = order.package.package;
    const answer = (error?: { code: string; message: string }) =>
      this.send("specialist.installed", {
        requestId: order.requestId,
        specialist: id,
        version,
        status: error ? "error" : "ok",
        ...(error ? { error } : {}),
      });
    const going = () => {
      if (this.closed) throw new SpecialistRefused("stopped", "The node stopped.");
    };
    try {
      going();
      const { grant } = order.approval;
      const wanted = grant.kind === "specialist.install" ? grant.runtimes : [];
      if (wanted.length) {
        const sandbox = await sandboxes.find();
        if ("code" in sandbox) throw new SpecialistRefused(sandbox.code, sandbox.message);
      }
      const images = wanted.map((name) => {
        const found = runtimes.find((runtime) => runtime.id === name);
        if (!found) throw new SpecialistRefused("runtime", `It has no environment ${name}.`);
        return found;
      });
      await admission.install(order);
      for (const tool of install) {
        going();
        await devflow.install(tool);
      }
      for (const image of images) {
        going();
        await sandboxes.pull(image);
      }
      going();
      await store.add(order.package);
      this.log.info("installed a specialist", { specialist: id, version });
      answer();
    } catch (error) {
      const said = refusal(error);
      this.log.warn("did not install a specialist", {
        specialist: id,
        version,
        code: said?.code ?? "node_error",
        ...(said ? {} : { error: (error as Error).message }),
      });
      answer(said ?? { code: "node_error", message: "The node could not install it." });
    }
    await this.endWithdrawn();
    await this.tell();
  }

  private async withdraw(order: Order<"specialist.withdraw">): Promise<void> {
    try {
      await this.options.store.withdraw(order.withdrawals);
    } catch (error) {
      const said = refusal(error);
      this.log.warn("did not take a list of withdrawn specialists", {
        code: said?.code ?? "node_error",
      });
      return;
    }
    await this.endWithdrawn();
    await this.tell();
  }

  private async endWithdrawn(): Promise<void> {
    for (const [runId, { pkg }] of this.runs)
      if (pkg) {
        const usable = await this.options.store.get(pkg.id, pkg.version).then(
          () => true,
          () => false,
        );
        if (!usable) await this.stop(runId, "specialist_withdrawn");
      }
  }

  private async check(order: Order<"specialist.check">): Promise<void> {
    let found: { missing: SpecialistMissing[]; runtime?: string };
    let parts: Awaited<ReturnType<typeof partsOf>>;
    try {
      const { pkg, folder } = await this.options.admission.place(order, order.scope);
      found = await this.needs(pkg, folder);
      if (!found.missing.some((one) => ["git", "repository"].includes(one.code)))
        parts = await this.partsIn(folder);
    } catch (error) {
      const said = refusal(error) ?? {
        code: "node_error",
        message: "The node could not look at it.",
      };
      found = { missing: [said] };
    }
    this.send("specialist.checked", {
      requestId: order.requestId,
      missing: found.missing,
      ...(found.runtime ? { runtime: found.runtime } : {}),
      ...parts,
    });
  }

  private partsIn(folder: string): ReturnType<typeof partsOf> {
    const same = this.looks.get(folder);
    if (same) return same;
    // Parts are a help to choose: a check does not wait long for them.
    if (this.looks.size >= MOST_LOOKS) return Promise.resolve(undefined);
    const look = this.looking
      .then(() => partsOf(folder, childEnv(this.options.env), this.exec))
      .catch(() => undefined)
      .finally(() => this.looks.delete(folder));
    this.looks.set(folder, look);
    this.looking = look;
    return look;
  }

  /** What a run of `pkg` on `folder` needs, and which of it is not there. */
  private async needs(pkg: SpecialistPackage, folder: string) {
    const { sandboxes, devflow, claudeBin, node } = this.options;
    const out: SpecialistMissing[] = [];
    const sandbox = await sandboxes.find();
    if ("code" in sandbox) out.push(sandbox);
    const tool = pkg.install.find((one) => one.tool === "devflow");
    const binary = tool && (await devflow.find(tool));
    if (!binary) out.push(missing("tool", "What this Specialist runs is not installed here."));
    const claude = claudeBin();
    if (!claude) out.push(missing("cli", claudeMissing("this computer")));
    else if (node.detection.clis.some((cli) => cli.name === "claude" && cli.loggedIn === false))
      out.push(missing("cli_login", "Claude Code is not signed in on this computer."));
    if (!programOf("git", this.options.env ?? process.env))
      out.push(missing("git", "Git is not installed on this computer."));
    const problem = await repositoryProblem(folder);
    if (problem) out.push(problem);
    const runner = await runnerOf(folder);
    let runtime: SpecialistRuntime | undefined;
    if ("code" in runner) out.push(runner);
    else {
      runtime = runtimeFor(pkg, runner);
      if (!runtime)
        out.push(missing("language", "This Specialist has no environment for the project."));
      else if ("at" in sandbox && !(await sandboxes.has(runtime)))
        out.push(
          missing("runtime", `The environment ${runtime.id} is not downloaded: install it first.`),
        );
    }
    return {
      missing: out,
      ...(runtime ? { runtime: runtime.id } : {}),
      ...(binary && claude && runtime && !("code" in runner) && "at" in sandbox
        ? { ready: { binary, claude, runtime, test: runner.test, dockerAt: sandbox.at } }
        : {}),
    };
  }

  private start(order: SpecialistStart): Promise<void> {
    return this.options.supervisor.answering(() => this.take(order));
  }

  private async take(order: SpecialistStart): Promise<void> {
    const { runId } = order;
    if (this.runs.has(runId) || this.closed) return;
    // Known before anything is waited for: a cancel may be right behind.
    const run: Run = { pids: [] };
    this.runs.set(runId, run);
    const before = specialistDone.safeParse(await readJson(this.doneOf(runId)).catch(() => {}));
    if (before.success) {
      this.runs.delete(runId);
      this.options.node.send(before.data);
      return;
    }
    const since = Date.now();
    let ended: Ended;
    try {
      ended = await this.run(order, run);
    } catch (error) {
      const said = refusal(error);
      if (!said) this.log.error("a specialist failed", { runId, error: (error as Error).message });
      ended = {
        status: "error",
        error: said ?? { code: "node_error", message: "The node could not run the Specialist." },
      };
    }
    const { stopped } = run;
    if (stopped === "cancelled") ended = { status: "cancelled" };
    else if (stopped && stopped !== "closing")
      ended = { status: "error", error: { code: stopped, message: STOPS[stopped] } };
    // Closing: what was written as it began says that it was interrupted.
    if (stopped === "closing") {
      this.runs.delete(runId);
      return;
    }
    const done = this.doneMessage(runId, ended, since);
    if (run.begun) await this.keep(done).catch(() => {});
    // The same order may come again: its click counts as used, and nothing else is kept of it.
    else if (stopped === "cancelled")
      await this.options.admission
        .drop(order.approval)
        .catch(() => this.log.warn("a cancelled run's click could not be used up", { runId }));
    // Only now: asked again before, it would be told that it was interrupted.
    this.runs.delete(runId);
    // After its own is kept, so this one counts as the newest.
    await this.prune().catch(() => {});
    this.log.info("specialist ended", {
      runId,
      status: done.status,
      ...(done.error ? { code: done.error.code } : {}),
    });
    this.options.node.send(done);
  }

  private doneMessage(runId: string, ended: Ended, since: number): SpecialistDone {
    return {
      v: PROTOCOL_MAJOR,
      type: "specialist.done",
      runId,
      ...ended,
      durationMs: Math.max(0, Date.now() - since),
    };
  }

  /** By the hash of its id, which then names no other place. */
  private reportOf(runId: string): string {
    const name = new Bun.CryptoHasher("sha256").update(runId).digest("hex").slice(0, 32);
    return join(this.options.reportsDir, name);
  }
  private doneOf(runId: string): string {
    return join(this.reportOf(runId), DONE);
  }

  private async keep(done: SpecialistDone): Promise<void> {
    await privateDir(this.reportOf(done.runId));
    await writePrivateFile(this.doneOf(done.runId), `${JSON.stringify(done)}\n`);
  }

  private async prune(): Promise<void> {
    const { reportsDir } = this.options;
    const names = await readdir(reportsDir).catch(() => []);
    const aged = names.map((name) => ({
      name,
      at: Bun.file(join(reportsDir, name, DONE)).lastModified,
    }));
    aged.sort((a, b) => b.at - a.at);
    for (const { name } of aged.slice(KEPT_REPORTS))
      await rm(join(reportsDir, name), { recursive: true, force: true });
  }

  private async run(order: SpecialistStart, run: Run): Promise<Ended> {
    const { admission, supervisor, clock, runDir, profiles } = this.options;
    const { runId, approval, scope } = order;
    const { grant } = approval;
    const since = Date.now();
    if (grant.kind !== "specialist.run" || grant.runId !== runId)
      throw new SpecialistRefused("approval_invalid", "The approval is for something else.");
    // Looked at before the click is used: what is missing costs the operator no other click.
    const asked = await admission.place(grant, scope);
    const needs = await this.needs(asked.pkg, asked.folder);
    const [lacks] = needs.missing;
    if (lacks || !needs.ready)
      throw new SpecialistRefused(lacks?.code ?? "tool", lacks?.message ?? "Something is missing.");
    const { binary, claude, runtime, test, dockerAt } = needs.ready;
    const login = await loginFor(order.cliProfiles, {
      profiles,
      byCommand: false,
      env: this.options.env,
    });
    const env = childEnv(login.env);
    if (env[ACCOUNT_VAR])
      throw new ProfileUnavailable(
        "An account opened by a command of its person's does not run here: choose another.",
      );

    // Stopped while it was looked at: it then has no place in line to leave.
    if (run.stopped) return { status: "cancelled" };
    this.send("specialist.progress", { runId, stage: "waiting" });
    const work = await supervisor.place({
      kind: "turn",
      id: `specialist ${runId}`,
      agentId: grant.agentId,
      priority: "operator",
      size: JSON.stringify(order).length,
      onWait: () => {},
    });
    if (!work) {
      if (run.stopped) return { status: "cancelled" };
      const refused = supervisor.diskFull
        ? { code: "disk_full", message: "This computer's disk is full." }
        : { code: "limit", message: "This computer is busy: try again in a while." };
      throw new SpecialistRefused(refused.code, refused.message);
    }
    run.work = work;
    const dir = join(
      runDir,
      new Bun.CryptoHasher("sha256").update(runId).digest("hex").slice(0, 16),
    );
    run.dir = dir;
    let alarm: Alarm | undefined;
    let watch: Alarm | undefined;
    try {
      if (run.stopped) return { status: "cancelled" };
      run.pkg = asked.pkg;
      const { pkg, folder } = await admission.run(approval, scope);
      run.begun = true;
      watch = clock.every(DISK_MS, () => void this.weigh(runId, dir).catch(() => {}));
      alarm = clock.after(pkg.limits.seconds * 1000, () => void this.stop(runId, "timeout"));
      const interrupted = { code: "interrupted", message: "The node stopped while it ran." };
      await this.keep(this.doneMessage(runId, { status: "error", error: interrupted }, since));
      this.log.info("specialist started", { runId, specialist: pkg.id, version: pkg.version });
      this.send("specialist.progress", { runId, stage: "preparing" });
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const project = join(dir, "project");
      const { commit } = await copyProject(
        folder,
        project,
        attackSettings(pkg, { image: runtime.image, test, model: order.model }),
        env,
        grant.paths,
        () => run.stopped !== undefined,
        this.exec,
      );
      const which = (name: string) => programOf(name, env) ?? name;
      const attacking: AttackRun = {
        work,
        devflow: binary,
        programs: { claude, docker: which("docker"), dockerAt, git: which("git") },
        dir,
        project,
        paths: grant.paths,
        reportDir: join(this.reportOf(runId), "report"),
        env,
        onPid: async (pid) => {
          run.pids.push(pid);
          await writePrivateFile(join(dir, DOCKER_AT), JSON.stringify(dockerAt));
          await writePrivateFile(join(dir, PIDS), JSON.stringify(run.pids));
          // Stopped as it started: the stop did not see it.
          if (run.stopped) await work.stop();
        },
      };
      for (const [stage, step] of [
        ["proving_sandbox", proveSandbox],
        ["attacking", attack],
      ] as const) {
        if (run.stopped) return { status: "cancelled" };
        this.send("specialist.progress", { runId, stage });
        const report = await step(attacking);
        if (report)
          return {
            status: "ok",
            counts: report.counts,
            commit,
            // One whose path the message cannot hold is left out, and the result still goes.
            ...(specialistDone.shape.report.safeParse(attacking.reportDir).success
              ? { report: attacking.reportDir }
              : {}),
            ...(grant.share ? { findings: report.findings } : {}),
          };
      }
      throw new SpecialistRefused("attack_failed", "The attack could not run.");
    } finally {
      alarm?.cancel();
      watch?.cancel();
      await work.close();
      await this.clear(dir, run.pids);
    }
  }

  /** Ends a run and all it started, its containers too, which `run` sweeps as it ends. */
  private async stop(runId: string, why: NonNullable<Run["stopped"]>): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.stopped ??= why;
    if (run.work) await run.work.stop();
    else this.options.supervisor.leave("turn", `specialist ${runId}`);
  }

  /**
   * Ends every run, and goes no further with an install. With `clean`, what
   * Docker could not be asked to end is still seen to: the node stays.
   */
  async stopAll({ clean = false } = {}): Promise<void> {
    this.closed = true;
    this.leaving = !clean;
    await Promise.all([...this.runs.keys()].map((runId) => this.stop(runId, "closing")));
    while (this.runs.size) await Bun.sleep(20);
  }
}

/** The environment of the package a project's tests run in. */
function runtimeFor(pkg: SpecialistPackage, { runtime }: Runner): SpecialistRuntime | undefined {
  return pkg.runtimes.find(({ id }) =>
    typeof runtime === "string" ? id === runtime : id.startsWith(`${runtime.language}-`),
  );
}
