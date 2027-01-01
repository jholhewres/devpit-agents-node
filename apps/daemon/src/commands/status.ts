import { parseArgs } from "node:util";
import {
  ActionStore,
  type DiskUse,
  diskUse,
  isAlive,
  leftRunning,
  type NodeRuntime,
  nameOf,
  namesOf,
  readRuntimeState,
} from "@devpit/node-core";
import { AutoUpdateConsent, updateSeen } from "../auto-update.ts";
import type { Command, CommandContext } from "../context.ts";
import { isCompiled, layoutOf } from "../install.ts";
import { askInstance, instanceSocket, type Problem } from "../instance.ts";
import { readLocalState } from "../local.ts";
import { serviceState } from "./service.ts";

/** What `status --json` prints, for scripts and for `update`. */
export type StatusReport = {
  paired: boolean;
  /** The pairing cannot be read, so it is not known. */
  unreadable?: true;
  running: boolean;
  connected: boolean;
  version?: string;
  sessions?: number;
  /** It runs nothing, and nothing waits or is asked in a session. */
  idle?: boolean;
  /** What the node itself costs, as of its last look. */
  runtime?: NodeRuntime;
  /** What the node could not do, as it says itself. */
  problems?: Problem[];
  /** Whether the service of this account starts by itself, where there is one. */
  autostart?: boolean;
  /** The service here is a server's, which no app takes the place of. */
  system?: true;
  /** How many things an agent asked that only the person can do, on the page. */
  asked?: number;
  /** The desktop app can run this version itself. */
  app?: true;
  /** A version let out to this computer; `auto`, that the node installs it by itself once idle. */
  update?: { version: string; failed?: true; auto: boolean };
};

/** What the node takes on this disk, for `status` and the local page. */
export function diskOf({ paths }: CommandContext): Promise<DiskUse> {
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  return diskUse({
    home: paths.home,
    agentsDir: paths.agents,
    conversationsDir: paths.conversations,
    ...(layout ? { versions: layout.versions } : {}),
  });
}

/** Megabytes, with a decimal while it says something. */
const mbOf = (bytes: number) => {
  const mb = bytes / 1048576;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
};

const PROBLEM_WORDS: Record<Problem, string> = {
  turns_not_recorded:
    "the last turn could not be written to disk; an agent's message that cannot be is not run",
};

/** What each shortage holds up, in words. */
const PRESSURES: Record<NonNullable<NodeRuntime["pressure"]>[number], string> = {
  memory: "memory: nothing new starts until some is free",
  // Only a node up to 0.8.8, still running as this one is installed, says it.
  load: "processor: only what you ask for starts",
  tmux: "tmux does not answer: sessions cannot be read or typed in",
  disk: "disk: full, so nothing new starts",
};

const list = (counts: Record<string, number>) =>
  Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([what, n]) => `${n} ${what}`)
    .join(", ");

/** Whether this node is paired, running and connected, as its files and its socket say. */
export async function readStatus(ctx: CommandContext) {
  const local = await readLocalState(ctx);
  const credentials = local.credentials;
  const state = await readRuntimeState(ctx.paths.state);
  // A node is running only if it answers on its socket: a pid in the state file may be reused.
  const socket = instanceSocket(ctx.paths.home);
  const told = socket ? await askInstance(socket) : undefined;
  const answering = socket ? told !== undefined : undefined;
  const stateLive = state !== undefined && state.connection !== "stopped" && isAlive(state.pid);
  // The socket answers before a starting node has written its state.
  const starting = answering === true && !stateLive;
  const running = (answering ?? true) && stateLive;

  const report: StatusReport = {
    paired: credentials !== undefined,
    ...(local.credentialsError ? { unreadable: true as const } : {}),
    running,
    connected: running && state?.connection === "online",
    ...(running && state?.version ? { version: state.version } : {}),
    ...(running && state ? { sessions: state.sessions } : {}),
    ...(running && state?.runtime ? { runtime: state.runtime } : {}),
    ...(running && told ? { idle: told.idle } : {}),
    ...(running && told?.problems.length ? { problems: told.problems } : {}),
  };
  return { report, local, state, starting, running };
}

export const statusCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({ args, options: { json: { type: "boolean", default: false } } });
  const { report, local, state, starting, running } = await readStatus(ctx);
  const credentials = local.credentials;
  if (values.json) {
    const service = await serviceState(ctx).catch(() => undefined);
    // A server's is root's to change.
    const own = !service
      ? {}
      : service.scope === "user"
        ? { autostart: service.autostart }
        : { system: true as const };
    const { version, failed } = await updateSeen(ctx.paths);
    const auto = version && (await new AutoUpdateConsent(ctx.paths.updates).allowed());
    const update = version && {
      update: { version, auto: auto === true, ...(failed ? { failed } : {}) },
    };
    const asked = (await new ActionStore(ctx.paths.actions).waiting()).length;
    // No disk here: an update waits for this answer, and a large folder takes long to count.
    ctx.out(
      JSON.stringify({
        ...report,
        ...own,
        ...(update || {}),
        ...(asked ? { asked } : {}),
        app: true,
      } satisfies StatusReport),
    );
    return credentials ? 0 : 1;
  }
  ctx.out(`Env:        ${ctx.nodeEnv}`);
  ctx.out(`Home:       ${ctx.paths.home}`);
  ctx.out(
    `Paired:     ${credentials ? `yes (node ${credentials.nodeId})` : local.credentialsError ? `unknown: ${local.credentialsError}` : "no"}`,
  );
  if (credentials) ctx.out(`Cloud:      ${credentials.cloud}`);
  if (starting) {
    ctx.out("Running:    yes (starting)");
  } else if (!running || !state) {
    ctx.out("Running:    no");
  } else {
    ctx.out(`Running:    yes (pid ${state.pid}, since ${state.startedAt})`);
    if (state.version) ctx.out(`Version:    ${state.version}`);
    const connected = state.connection === "online";
    const reason = state.refusedReason ? ` (${state.refusedReason})` : "";
    ctx.out(`Connected:  ${connected ? "yes" : `no, ${state.connection}${reason}`}`);
    const { runtime } = state;
    // Counted once a minute: left out when sessions came or went since.
    const byState = Object.values(runtime?.sessionsByState ?? {}).reduce((a, b) => a + b, 0);
    const states = runtime && byState === state.sessions ? list(runtime.sessionsByState) : "";
    ctx.out(`Sessions:   ${state.sessions}${states ? ` (${states})` : ""}`);
    ctx.out(`Turns:      ${state.turns}`);
    if (runtime) {
      const waits = list(runtime.queue);
      if (waits) ctx.out(`Waiting:    ${waits}`);
      const mb = Math.round(runtime.memoryBytes / 1048576);
      ctx.out(
        `Node:       ${mb} MB, ${runtime.cpuPercent}% of a core, timers up to ${Math.round(runtime.loopDelayMs.max)} ms late`,
      );
      for (const short of runtime.pressure ?? []) ctx.out(`Short of:   ${PRESSURES[short]}`);
    }
  }
  for (const problem of report.problems ?? []) ctx.out(`Problem:    ${PROBLEM_WORDS[problem]}`);
  ctx.out(
    `Folders:    ${local.foldersError ? `none allowed: ${local.foldersError}` : local.free ? "any of this computer" : local.automatic ? "your common folders, by themselves" : local.folders}`,
  );
  const disk = await diskOf(ctx);
  ctx.out(
    `Disk:       ${mbOf(disk.home)} of its own, ${mbOf(disk.conversations)} of its agents' conversations${disk.versions === undefined ? "" : `, ${mbOf(disk.versions)} of installed versions`}`,
  );
  // Programs the operator, or an agent, detached on purpose: the node leaves them, and says so.
  const left = await leftRunning(ctx.paths.sessions);
  if (left.length) ctx.out(`Left over:  ${namesOf(left, nameOf)}, started in sessions now closed`);
  return credentials ? 0 : 1;
};
