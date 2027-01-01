import { rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  type Credentials,
  cloudEndpoint,
  DevpitNode,
  Diagnosis,
  detect,
  EXIT_ENDED,
  isAlive,
  isRevoked,
  keepsCodexKey,
  type Logger,
  listenToApp,
  loadConfig,
  loadCredentials,
  markRevoked,
  readRuntimeState,
  streamLogger,
} from "@devpit/node-core";
import { type Command, type CommandContext, defaultCommand } from "../context.ts";
import { warnExposed } from "../exposed.ts";
import { features } from "../features.ts";
import { isCompiled, layoutOf, selfCommand } from "../install.ts";
import { holdInstance } from "../instance.ts";
import { logPath, trimLog } from "../launchd.ts";
import { putLauncher } from "../launcher.ts";
import { profileProblem } from "../local-settings.ts";
import { defaultName, nodeArch, nodeOs } from "../platform.ts";
import { VERSION } from "../version.ts";
import { commandFor, EXIT_CONFIG, managerOf } from "./service.ts";

/** How often a node looks at whether the node was paired, paired again or unpaired. */
const PAIRING_POLL_MS = 2000;
/** How long a Mac waits to start a node whose settings are wrong again. */
const RETRY_MS = 5 * 60_000;
/** How long nothing must have worked for a node that is to end when its work does. */
const FINISHED_MS = 3000;

/** The stored pairing; a file the node refuses counts as none, said once. */
async function pairing(
  ctx: CommandContext,
  logger: Logger,
  said: { error?: string },
): Promise<Credentials | undefined> {
  try {
    const found = await loadCredentials(ctx.paths, warnExposed(logger));
    delete said.error;
    return found;
  } catch (error) {
    const { message } = error as Error;
    if (said.error !== message) logger.warn("cannot read the pairing", { error: message });
    said.error = message;
    return undefined;
  }
}

/** Says when the log turns closer, as `devpit-node diagnose` has it, and when it goes back. */
class LogLevel {
  private closer = false;
  private readonly diagnosis: Diagnosis;

  constructor(
    path: string,
    private readonly always: boolean,
  ) {
    this.diagnosis = new Diagnosis(path);
  }

  readonly get = () => (this.always || this.closer ? "debug" : "info");

  async look(logger: Logger): Promise<void> {
    const until = await this.diagnosis.until();
    if (this.closer === (until !== undefined)) return;
    this.closer = until !== undefined;
    if (until) logger.info("the log is closer for a while", { until: until.toISOString() });
    else logger.info("the log is the usual one again");
  }
}

/**
 * Resolves once `until` holds for the stored pairing, or with undefined when
 * aborted. `look` is called each time it looks.
 */
async function watchPairing(
  ctx: CommandContext,
  logger: Logger,
  signal: AbortSignal,
  until: (found: Credentials | undefined) => boolean,
  look: () => Promise<void>,
): Promise<{ found: Credentials | undefined } | undefined> {
  const said = {};
  while (!signal.aborted) {
    await look();
    const found = await pairing(ctx, logger, said);
    if (until(found)) return { found };
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, PAIRING_POLL_MS);
      signal.addEventListener("abort", done);
    });
  }
  return undefined;
}

/** launchd would start it again at once, for ever, where systemd stops at this exit code. */
async function misconfigured(ctx: CommandContext, stop: AbortSignal): Promise<number> {
  if (managerOf(ctx) === "launchd" && !stop.aborted)
    await new Promise<void>((done) => {
      const timer = setTimeout(done, RETRY_MS);
      stop.addEventListener("abort", () => (clearTimeout(timer), done()), { once: true });
    });
  return EXIT_CONFIG;
}

export const runCommand: Command = async (args, given) => {
  // Started from a session, it is no part of it: neither is what it starts, its own update too.
  const ctx: CommandContext = { ...given, env: { ...given.env, DEVPIT_SESSION_ID: undefined } };
  const { values } = parseArgs({
    args,
    options: {
      debug: { type: "boolean", default: false },
      // Under systemd: waits to be paired, and ends when the pairing changes, to be started again.
      service: { type: "boolean", default: false },
      // The same under the desktop app, which asks on stdin (`listenToApp`) and whose end ends it.
      app: { type: "boolean", default: false },
    },
  });
  const kept = values.service || values.app;
  if (values.service && process.platform === "darwin") await trimLog(logPath(ctx, ctx.nodeEnv));
  // Not worth failing for: the page still opens the way it did.
  if (values.service && isCompiled())
    await putLauncher(ctx, selfCommand("screen", "--open")).catch(() => {});
  const level = new LogLevel(ctx.paths.diagnosis, values.debug);
  const logger = streamLogger(undefined, level.get);
  const look = () => level.look(logger);
  await look();
  const ending = new AbortController();
  const end = () => ending.abort();
  process.once("SIGINT", end);
  process.once("SIGTERM", end);
  let all = false;
  let finishing: ReturnType<typeof setInterval> | undefined;
  // Until it is known: a session taken back may be at work.
  let working = () => true;
  let ended = false;
  const endAll = () => {
    all = true;
    end();
  };
  const finish = () => {
    let quietAt = Date.now();
    finishing ??= setInterval(() => {
      if (working()) quietAt = Date.now();
      else if (Date.now() - quietAt >= FINISHED_MS) endAll();
    }, 500);
  };
  const stay = () => {
    clearInterval(finishing);
    finishing = undefined;
  };
  const deafen = values.app
    ? listenToApp(Bun.stdin.stream(), {
        asked: (ask) => ({ quit: endAll, finish, stay })[ask](),
        gone: end,
      })
    : () => {};
  try {
    const code = await run();
    // Asked before there was a node, there was nothing to end.
    return ended && code === 0 ? EXIT_ENDED : code;
  } finally {
    stay();
    deafen();
  }

  /** Only the operator can fix it. The app that holds the node shows it at once. */
  async function unusable(): Promise<number> {
    if (values.app) return EXIT_CONFIG;
    return values.service ? misconfigured(ctx, ending.signal) : 1;
  }

  async function run(): Promise<number> {
    let credentials: Credentials | undefined;
    if (kept) {
      logger.info("devpit-node starting", { version: VERSION, env: ctx.nodeEnv });
      const said = {};
      credentials = await pairing(ctx, logger, said);
      if (!credentials) {
        logger.info(`not paired yet; run: ${commandFor(ctx.nodeEnv)} pair`);
        working = () => false;
        const paired = await watchPairing(ctx, logger, ending.signal, (c) => c !== undefined, look);
        credentials = paired?.found;
        working = () => true;
        if (!credentials) {
          // One that cannot be read may still have sessions open.
          const last: { error?: string } = {};
          await pairing(ctx, logger, last);
          ended = all && !last.error;
          return 0;
        }
      }
    } else credentials = await loadCredentials(ctx.paths, warnExposed(logger));
    if (!credentials) {
      ctx.err(`This node is not paired yet. Run \`${commandFor(ctx.nodeEnv)} pair\` first.`);
      return 1;
    }
    const { token } = credentials;
    // Nothing is sent or run for it any more: what is checked below does not matter to it.
    const gone = await isRevoked(ctx.paths, token);
    // Of a pairing this one took the place of.
    if (!gone) await rm(ctx.paths.revoked, { force: true });
    // The token goes only to the cloud it was paired with; another named cloud means pairing again.
    const named = ctx.env.DEVPIT_NODE_CLOUD || ctx.config.cloud;
    if (!gone && named && cloudEndpoint(named).ws !== credentials.cloud) {
      ctx.err(
        `This node is paired with ${credentials.cloud}, not ${cloudEndpoint(named).ws}. To move it, run: devpit-node pair --cloud ${named} --force`,
      );
      return unusable();
    }
    // Checked at each start, wherever it was named: the CLI runs the hooks its settings name.
    const problem = gone ? undefined : await profileProblem(ctx);
    if (problem) {
      ctx.err(
        `The Claude Code profile cannot be used: ${problem} Fix it, or choose another with: ${commandFor(ctx.nodeEnv)} config set claude-profile FOLDER`,
      );
      return unusable();
    }
    const root = values.app && isCompiled() ? layoutOf(process.execPath)?.root : undefined;
    const instance = await holdInstance(
      ctx.paths.home,
      root ? { pid: process.pid, root } : undefined,
    );
    if (instance === "held") {
      ctx.err(`A node is already running for ${ctx.paths.home}.`);
      return 1;
    }
    if (instance === "unsupported") {
      // A home path too long for a socket: the state file's pid is the only sign.
      const previous = await readRuntimeState(ctx.paths.state);
      if (
        previous &&
        previous.pid !== process.pid &&
        previous.connection !== "stopped" &&
        isAlive(previous.pid)
      ) {
        ctx.err(`A node may already be running for ${ctx.paths.home} (pid ${previous.pid}).`);
        return 1;
      }
    }
    const endpoint = cloudEndpoint(credentials.cloud);
    const node = new DevpitNode({
      paths: ctx.paths,
      credentials,
      url: endpoint.ws,
      version: VERSION,
      os: nodeOs(),
      arch: nodeArch(),
      defaultName: ctx.config.name ?? defaultName(),
      logger,
      env: ctx.env,
      detect: () => detect({ env: ctx.env, codexKey: () => keepsCodexKey(ctx.paths) }),
    });
    const running = await features(
      node,
      ctx,
      logger,
      instance === "unsupported" ? undefined : instance.tells,
      kept && !gone,
      gone,
    );
    working = running.working;
    let revoking: Promise<boolean> | undefined;
    let over = false;
    const revoke = async () => {
      // Paired again in its place, only the pairing before was revoked: the node starts anew with
      // the other. One that cannot be read may be that other: it is read again until this node ends.
      let now: { token?: string | undefined } | undefined;
      while (!now && !over) {
        now = await loadCredentials(ctx.paths).then(
          (found) => ({ token: found?.token }),
          () => undefined,
        );
        if (!now) await Bun.sleep(500);
      }
      if (!now || (now.token && now.token !== token)) return false;
      logger.warn(
        `this computer was revoked: its work ends here. To use it again, run: ${commandFor(ctx.nodeEnv)} pair --force`,
      );
      // Before anything ends: a node that starts in the middle of it goes on with it.
      await markRevoked(ctx.paths, token).catch((error: Error) =>
        logger.error("could not write down that it was revoked", { error: error.message }),
      );
      await running.revoke();
      logger.info("all its work ended");
      return true;
    };
    node.onRefused((reason) => {
      // Any other refusal, or a cloud that is away, ends nobody's work.
      if (reason !== "revoked") return;
      revoking ??= revoke().catch((error: Error) => {
        logger.error("could not end all its work", { error: error.message });
        return false;
      });
    });
    if (gone) node.connection.refuse("revoked");
    else {
      await node.start();
      logger.info("devpit-node running", { cloud: endpoint.ws, home: ctx.paths.home });
    }

    // Unpaired or paired again, the node never goes on with a token that is no longer its own.
    // Another default account is another folder for all the node does: it starts anew with it.
    let moved = false;
    const lookAll = async () => {
      await look();
      if (!kept || running.working()) return;
      const now = await loadConfig(ctx.paths.config).catch(() => undefined);
      moved =
        now !== undefined &&
        (now.claudeConfigDir !== ctx.config.claudeConfigDir ||
          // Another command, or the same one changed.
          defaultCommand(ctx.paths.home, now)?.program !==
            defaultCommand(ctx.paths.home, ctx.config)?.program);
    };
    const until = (found: Credentials | undefined) => moved || found?.token !== token;
    const changed = await watchPairing(ctx, logger, ending.signal, until, lookAll);
    if (!changed) logger.info("stopping");
    else if (moved) logger.info("agents have another default account, starting again");
    else if (kept) logger.info("the pairing changed, starting again");
    else logger.warn(changed.found ? "paired again: start the node again" : "no longer paired");
    over = true;
    // The end wins over a new pairing: its app does not start another.
    if (all && !gone) {
      // Just started to end what was left, it tells the cloud too, where that is there.
      for (let i = 0; i < 50 && !node.connection.online; i++) await Bun.sleep(100);
      await running.end();
      ended = true;
    } else {
      // Revoked, its work ends whole before it stops, so that its app may quit.
      const revoked = all && (await revoking) === true;
      await running.stop();
      ended = revoked;
    }
    await revoking;
    await node.stop();
    if (instance !== "unsupported") await instance.release();
    return 0;
  }
};
