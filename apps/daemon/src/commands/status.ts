import { AllowList, isAlive, loadCredentials, readRuntimeState } from "@devpit/node-core";
import type { Command } from "../context.ts";

export const statusCommand: Command = async (_args, ctx) => {
  const credentials = await loadCredentials(ctx.paths).catch(() => undefined);
  const state = await readRuntimeState(ctx.paths.state);
  const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
  await list.load().catch(() => {});
  const running = state !== undefined && state.connection !== "stopped" && isAlive(state.pid);

  ctx.out(`Home:       ${ctx.paths.home}`);
  ctx.out(`Paired:     ${credentials ? `yes (node ${credentials.nodeId})` : "no"}`);
  if (credentials) ctx.out(`Cloud:      ${credentials.cloud}`);
  if (!running) {
    ctx.out("Running:    no");
  } else {
    ctx.out(`Running:    yes (pid ${state.pid}, since ${state.startedAt})`);
    const connected = state.connection === "online";
    const reason = state.refusedReason ? ` (${state.refusedReason})` : "";
    ctx.out(`Connected:  ${connected ? "yes" : `no, ${state.connection}${reason}`}`);
    ctx.out(`Sessions:   ${state.sessions}`);
    ctx.out(`Turns:      ${state.turns}`);
  }
  ctx.out(`Folders:    ${list.list().length}`);
  return credentials ? 0 : 1;
};
