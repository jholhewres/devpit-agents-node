import { parseArgs } from "node:util";
import { isAlive, readRuntimeState } from "@devpit/node-core";
import type { Command } from "../context.ts";
import { instanceAlive, instanceSocket } from "../instance.ts";
import { readLocalState } from "../local.ts";

/** What `status --json` prints, for scripts and for `update`. */
export type StatusReport = {
  paired: boolean;
  running: boolean;
  connected: boolean;
  version?: string;
  sessions?: number;
};

export const statusCommand: Command = async (args, ctx) => {
  const { values } = parseArgs({ args, options: { json: { type: "boolean", default: false } } });
  const local = await readLocalState(ctx);
  const credentials = local.credentials;
  const state = await readRuntimeState(ctx.paths.state);
  // A node is running only if it answers on its socket: a pid in the state file may be reused.
  const socket = instanceSocket(ctx.paths.home);
  const answering = socket ? await instanceAlive(socket) : undefined;
  const stateLive = state !== undefined && state.connection !== "stopped" && isAlive(state.pid);
  // The socket answers before a starting node has written its state.
  const starting = answering === true && !stateLive;
  const running = (answering ?? true) && stateLive;

  if (values.json) {
    const report: StatusReport = {
      paired: credentials !== undefined,
      running,
      connected: running && state?.connection === "online",
      ...(running && state?.version ? { version: state.version } : {}),
      ...(running && state ? { sessions: state.sessions } : {}),
    };
    ctx.out(JSON.stringify(report));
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
    ctx.out(`Sessions:   ${state.sessions}`);
    ctx.out(`Turns:      ${state.turns}`);
  }
  ctx.out(
    `Folders:    ${local.foldersError ? `none allowed: ${local.foldersError}` : local.folders}`,
  );
  return credentials ? 0 : 1;
};
