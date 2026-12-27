import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alone,
  type Clock,
  type Logger,
  type NodePaths,
  readJson,
  writePrivateFile,
} from "@devpit/node-core";
import type { NodeCheck } from "@devpit/protocol";
import { z } from "zod";
import type { CommandContext } from "./context.ts";
import { isCompiled, type Layout, layoutOf, selfCommand } from "./install.ts";
import { compareVersions, releaseSource, type Source, VERSION_PATTERN } from "./release.ts";
import { ROLLOUT, signedFor } from "./signature.ts";
import { VERSION } from "./version.ts";

const consent = z.object({ auto: z.boolean() });

/** Whether this node updates itself: on until the operator turns it off here, never from the cloud. */
export class AutoUpdateConsent {
  constructor(private readonly path: string) {}

  async allowed(): Promise<boolean> {
    try {
      const data = await readJson(this.path);
      return data === undefined || consent.parse(data).auto;
    } catch {
      // A choice that cannot be read may be a no.
      return false;
    }
  }

  async set(auto: boolean): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify({ auto }, null, 2)}\n`);
  }
}

/** Who a release is let out to, signed apart from it: it changes while the release does not. */
const rollout = z.object({
  version: z.string().regex(VERSION_PATTERN),
  /** Of a hundred computers, how many take it; none while it is held back. */
  percent: z.number().int().min(0).max(100),
  /** When it was signed, in seconds: an older one put back says nothing. */
  serial: z.number().int().min(1),
});

const stored = z.object({
  /** Where this computer stands among the hundred is drawn from it, anew for each version. */
  seed: z.string().min(16),
  serial: z.number().int().min(0),
  /** A version that was undone here. */
  failed: z
    .object({ version: z.string(), at: z.number(), tries: z.number().int().min(1) })
    .optional(),
  /** The one let out to this computer, as last looked. */
  offered: z.string().regex(VERSION_PATTERN).optional(),
  /** The last put in use, and when. */
  done: z.object({ version: z.string(), at: z.number() }).optional(),
});
type Stored = z.infer<typeof stored>;

async function readState(paths: NodePaths): Promise<Stored> {
  const read = stored.safeParse(await readJson(paths.updateState).catch(() => undefined));
  return read.success ? read.data : { seed: randomBytes(16).toString("hex"), serial: 0 };
}

const writeState = (paths: NodePaths, state: Stored) =>
  writePrivateFile(paths.updateState, `${JSON.stringify(state, null, 2)}\n`);

/** One that did not come up may have met a cloud that was away: it is tried once more, a day later. */
const MAX_TRIES = 2;
const AGAIN_MS = 24 * 60 * 60_000;

/** How far a computer's clock may be behind. */
const AHEAD_S = 60 * 60;

/** From 0 to 99, always the same for one computer and version. */
export const placeOf = (seed: string, version: string): number =>
  createHash("sha256").update(`${seed} ${version}`).digest().readUInt32BE(0) % 100;

/** The version this computer should take now, of the one a source lets out; undefined for none. */
export async function offered(
  paths: NodePaths,
  source: Source,
  options: {
    keys?: readonly string[];
    current?: string;
    now?: number;
    /** Asked by a person: one that was undone here is offered all the same. */
    again?: boolean;
  } = {},
): Promise<string | undefined> {
  const { current = VERSION, now = Date.now() } = options;
  const scratch = await mkdtemp(join(tmpdir(), "devpit-node-rollout-"));
  let text: string;
  try {
    await source.get("ROLLOUT", join(scratch, "ROLLOUT"), 4096);
    text = await readFile(join(scratch, "ROLLOUT"), "utf8");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  // One file, so that what it says and its signature never come from two.
  const at = text.indexOf("-----BEGIN");
  const [said, signature] = [text.slice(0, at), text.slice(at)];
  if (at < 0 || !signedFor(ROLLOUT, new TextEncoder().encode(said), signature, options.keys))
    throw new Error("The rollout's signature is not the project's.");
  const { version, percent, serial } = rollout.parse(JSON.parse(said));
  // One from far ahead would have every later one refused, the one that mends a leaked key too.
  if (serial > now / 1000 + AHEAD_S) throw new Error("The rollout is dated in the future.");
  return alone(paths.updateState, async () => {
    const state = await readState(paths);
    if (serial < state.serial) throw new Error("The rollout is older than one already seen.");
    const out = compareVersions(version, current) > 0 && placeOf(state.seed, version) < percent;
    const { offered: before, ...rest } = state;
    if (serial > state.serial || before !== (out ? version : undefined))
      await writeState(paths, { ...rest, serial, ...(out ? { offered: version } : {}) });
    if (!out) return undefined;
    const { failed } = state;
    if (options.again) return version;
    if (failed?.version === version && (failed.tries >= MAX_TRIES || now - failed.at < AGAIN_MS))
      return undefined;
    return version;
  });
}

/** Writes down that a version was undone here, for the web and so as not to try it again and again. */
export const noteFailed = (paths: NodePaths, version: string, now = Date.now()): Promise<void> =>
  alone(paths.updateState, async () => {
    const state = await readState(paths);
    const before = state.failed?.version === version ? state.failed.tries : 0;
    await writeState(paths, { ...state, failed: { version, at: now, tries: before + 1 } });
  });

/** Writes down that a version came up well here, for its person to be told. */
export const noteDone = (paths: NodePaths, version: string, now = Date.now()): Promise<void> =>
  alone(paths.updateState, async () =>
    writeState(paths, { ...(await readState(paths)), done: { version, at: now } }),
  );

/** How long the page says that a version was put in use. */
const DONE_MS = 10 * 60_000;

/** What a person of this computer sees of updates, as last looked: nothing is asked of anyone. */
export type UpdateSeen = {
  /** Let out to this computer, and newer than the one in use. */
  version?: string;
  /** It was tried here and undone. */
  failed?: true;
  /** The version in use came just now. */
  done?: true;
};

export async function updateSeen(
  paths: NodePaths,
  current = VERSION,
  now = Date.now(),
): Promise<UpdateSeen> {
  const { offered: out, failed, done } = await readState(paths);
  if (out && compareVersions(out, current) > 0)
    return { version: out, ...(failed?.version === out ? { failed: true } : {}) };
  return done?.version === current && Math.abs(now - done.at) < DONE_MS ? { done: true } : {};
}

/** What the web is told of updates: only what the operator should know. */
export async function updateCheck(
  ctx: CommandContext,
  waiting?: string,
): Promise<NodeCheck | undefined> {
  const { failed } = await readState(ctx.paths);
  const say = (detail: string, fix: string): NodeCheck => ({
    id: "update",
    ok: false,
    required: false,
    detail,
    fix,
  });
  if (failed && compareVersions(failed.version, VERSION) > 0)
    return say(
      `${failed.version} did not connect on this computer, so it went back to ${VERSION}`,
      "devpit-node update",
    );
  if (waiting && compareVersions(waiting, VERSION) > 0)
    return say(`${waiting} is out; on a server you install it`, "sudo devpit-node update");
  return undefined;
}

const TICK_MS = 60_000;
/** Ticks between two looks at what is let out, with up to as many again so that not all ask at once. */
const LOOK = 180;
/** A computer that just started has other things to do. */
const FIRST = 5;
/** Work often follows work: the node has had nothing to do for this many ticks in a row. */
const QUIET = 3;
/** What was on its way from the cloud as the connection closed has come by then. */
const SETTLE_MS = 1000;
/** The longest a version takes to be downloaded and checked. */
const PREPARE_MS = 15 * 60_000;
/** A switch ends this process well before; past it, none came. */
const SWITCH_MS = 3 * 60_000;

export type AutoUpdateOptions = {
  /** Off when the operator said so; asked each time. */
  allowed: () => Promise<boolean>;
  /** Nothing runs, waits to start or is asked, in no session either. */
  idle: () => boolean;
  connection: { readonly online: boolean; start(): void; stop(): void };
  clock: Pick<Clock, "now" | "every">;
  logger: Logger;
  /** Gets the version let out to this computer ready, beside the one in use; undefined for none. */
  prepare: (stopped: AbortSignal) => Promise<string | undefined>;
  /** Sees what is let out, for its person to be told: also at work, and with this turned off. */
  look?: () => Promise<unknown>;
  /** Puts it in use from a process of its own, which ends this one: it settles only when that did not happen. */
  change: (version: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  tickMs?: number;
};

/**
 * Updates the node while it has nothing to do (docs/decisions.md): the version
 * is got ready first, then the node leaves the cloud, so that no work comes,
 * and only if still idle is it started again on the new one.
 */
export class AutoUpdate {
  private quiet = 0;
  private next: number;
  private nextLook: number;
  private working = false;
  private readonly stopped = new AbortController();
  private readonly alarm: { cancel(): void };
  private readonly tickMs: number;

  constructor(private readonly options: AutoUpdateOptions) {
    this.tickMs = options.tickMs ?? TICK_MS;
    this.nextLook = this.next = options.clock.now() + FIRST * this.tickMs;
    this.alarm = options.clock.every(this.tickMs, () => void this.tick());
  }

  stop(): void {
    this.stopped.abort();
    this.alarm.cancel();
  }

  async tick(): Promise<void> {
    const { clock, connection, idle, logger } = this.options;
    this.see();
    if (this.working || clock.now() < this.next) return;
    if (!connection.online || !idle()) {
      this.quiet = 0;
      return;
    }
    if (++this.quiet < QUIET) return;
    this.working = true;
    try {
      if (await this.attempt()) return;
      this.later();
    } catch (error) {
      logger.warn("could not look for an update", { error: (error as Error).message });
      this.later();
    } finally {
      this.working = false;
      this.quiet = 0;
    }
  }

  /** With no internet nothing is said: it is looked for again later. */
  private see(): void {
    const { clock, connection, look } = this.options;
    if (!look || !connection.online || clock.now() < this.nextLook) return;
    this.nextLook = this.hence();
    look().catch(() => {});
  }

  private hence(): number {
    return this.options.clock.now() + LOOK * this.tickMs * (1 + Math.random());
  }

  private later(): void {
    this.next = this.hence();
  }

  /** True when work came in between: it is tried again at the next quiet moment. */
  private async attempt(): Promise<boolean> {
    const { allowed, change, connection, idle, logger, prepare, sleep = Bun.sleep } = this.options;
    if (!(await allowed())) return false;
    const version = await prepare(this.stopped.signal);
    if (!version) return false;
    if (!idle() || !connection.online || !(await allowed())) return true;
    logger.info("updating: the node has nothing to do", { from: VERSION, to: version });
    connection.stop();
    try {
      await sleep(SETTLE_MS);
      if (!idle()) return true;
      await change(version);
      logger.warn("the update did not take place", { to: version });
      return false;
    } finally {
      // Ended meanwhile, by the update or not, the node stays away.
      if (!this.stopped.signal.aborted) connection.start();
    }
  }
}

/** The exit of `update --auto` when nothing is let out to this computer. */
export const NOTHING = 3;

/**
 * Where a test's releases come from, looked at every few seconds; what they
 * bring must be signed all the same.
 */
export const autoSource = (env: CommandContext["env"]): Source =>
  releaseSource(env.DEVPIT_NODE_UPDATE_FROM || undefined);

/**
 * What updates the node `run --service` runs, if anything may: production's,
 * installed, and by an account that owns what is installed. A server's belongs
 * to root, so there the operator is only told (`onWaiting`).
 */
export async function autoUpdate(
  ctx: CommandContext,
  node: Pick<AutoUpdateOptions, "idle" | "connection" | "clock" | "logger">,
  onWaiting: (version: string | undefined) => void,
): Promise<AutoUpdate | undefined> {
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  if (!layout || ctx.nodeEnv !== "prod") return undefined;
  const own = await ours(layout);
  const command = (...args: string[]) => selfCommand("--env", ctx.nodeEnv, "update", ...args);
  return new AutoUpdate({
    ...node,
    ...(ctx.env.DEVPIT_NODE_UPDATE_FROM ? { tickMs: 2000 } : {}),
    allowed: async () => {
      const allowed = await new AutoUpdateConsent(ctx.paths.updates).allowed();
      if (!allowed) onWaiting(undefined);
      return allowed;
    },
    look: () => offered(ctx.paths, autoSource(ctx.env)),
    prepare: async (stopped) => {
      if (!own) {
        onWaiting(await offered(ctx.paths, autoSource(ctx.env)));
        return undefined;
      }
      // Ended with the node: a service's stop waits for what the node waits for.
      const proc = Bun.spawn(command("--auto"), {
        env: ctx.env,
        cwd: "/",
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: stopped,
        timeout: PREPARE_MS,
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code === NOTHING) return undefined;
      const version = out.trim().split("\n").at(-1) ?? "";
      if (code !== 0 || !VERSION_PATTERN.test(version))
        throw new Error(err.trim().slice(0, 500) || `exit ${code}`);
      return version;
    },
    change: async (version) => {
      // It outlives this process: the service's stop ends the node alone (KillMode=process).
      const proc = Bun.spawn(command("--auto", "--ready", version), {
        env: ctx.env,
        cwd: "/",
        detached: true,
        windowsHide: true,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      proc.unref();
      // It ends first only when it changed nothing.
      // Nor does the wait hold this process, which the update is about to end.
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, SWITCH_MS).unref();
      await Promise.race([proc.exited, promise]);
      // Late, it must not end what the node takes from here on.
      proc.kill("SIGKILL");
    },
  });
}

/** Whether this account may change what is installed. */
export const ours = (layout: Layout): Promise<boolean> =>
  access(layout.root, constants.W_OK).then(
    () => true,
    () => false,
  );
