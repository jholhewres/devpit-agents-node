import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  closeSurely,
  isSessionId,
  loadCredentials,
  McpCommands,
  nameOf,
  namesOf,
  type PairFailure,
  type PairingCode,
  type PairResult,
  pair,
  paneRoot,
  panesOf,
  privateDir,
  resolveCloud,
  revokeToken,
  SettingsStore,
  type Unpaired,
  unpair,
} from "@devpit/node-core";
import { readStatus } from "./commands/status.ts";
import type { CommandContext } from "./context.ts";
import { sayExposed } from "./exposed.ts";
import { pinnedCommand } from "./install.ts";
import { isNew } from "./local-settings.ts";
import { defaultName, nodeArch, nodeOs } from "./platform.ts";
import { VERSION } from "./version.ts";

export type PairNode = {
  cloud?: string | undefined;
  name?: string | undefined;
  /** Pairs again over what is stored, even a credentials file that no longer loads. */
  force?: boolean;
  signal?: AbortSignal;
  onCode: (code: PairingCode) => void;
};

export type Paired =
  | (Extract<PairResult, { ok: true }> & {
      warning?: string;
      /** The CLI's own MCP servers were turned on, as this home is new. */
      cliServers?: true;
      /** And whether agents read its skills. */
      cliSkills?: boolean;
    })
  /** `reason` is of the pairing itself; none when this computer refused to start one. */
  | { ok: false; message: string; reason?: PairFailure };

/** The sessions an unpair ended, those that may go on, and the processes that do. */
type EndedSessions = { sessions: number; unsure: number; still?: string };

/** Ends this node's sessions: they belong to the pairing that opened them. */
export async function endSessions(ctx: CommandContext): Promise<EndedSessions> {
  const tmux = panesOf(ctx.paths.home, pinnedCommand("session-host"));
  const panes = (await tmux.panes()) ?? new Map<string, never>();
  // Those with a folder too: tmux may not answer, or have lost one that still runs.
  const folders = (await readdir(ctx.paths.sessions).catch(() => [])).filter(isSessionId);
  const ids = new Set([...folders, ...[...panes.keys()].map((name) => name.slice("dp-".length))]);
  const still: string[] = [];
  const closed = await Promise.all(
    [...ids].map(async (id) => {
      const dir = join(ctx.paths.sessions, id);
      const options = { dir, revoked: true, roots: paneRoot(panes.get(`dp-${id}`)) };
      const loop = { everyMs: 1000, leave: (round: number) => round >= 2 };
      const done = await closeSurely(tmux, `dp-${id}`, options, loop);
      const left = done ? [...done.stuck, ...done.left] : [];
      if (left.length) still.push(namesOf(left, nameOf));
      // Its folder stays with what is left of it, for the next unpair to find.
      if (!done || left.length) return false;
      // Nothing runs any more: a folder that will not go holds up no other session.
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return true;
    }),
  );
  // The sessions closed before belong to that pairing too.
  await rm(ctx.paths.closedSessions, { force: true });
  await rm(ctx.paths.ranTurns, { force: true });
  await rm(ctx.paths.ranAttempts, { force: true });
  const sessions = closed.filter(Boolean).length;
  const unsure = closed.length - sessions;
  return { sessions, unsure, ...(still.length ? { still: still.join(",") } : {}) };
}

/** Pairs this computer, for `pair` and the local screen alike. */
export async function pairNode(ctx: CommandContext, options: PairNode): Promise<Paired> {
  let existing: Awaited<ReturnType<typeof loadCredentials>>;
  let unreadable = false;
  try {
    existing = await loadCredentials(ctx.paths, sayExposed(ctx.err));
  } catch (error) {
    if (!options.force)
      return {
        ok: false,
        message: `${(error as Error).message}. Use --force to pair this node again.`,
      };
    unreadable = true;
  }
  if (existing && !options.force)
    return {
      ok: false,
      message: `This node is already paired (node ${existing.nodeId}). Use --force to pair it again.`,
    };
  // Found out now, not once the operator has approved a code there is nowhere to keep.
  try {
    await privateDir(ctx.paths.home);
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
  const first = isNew(ctx);
  const result = await pair({
    endpoint: resolveCloud(options.cloud, ctx.env, ctx.config, ctx.nodeEnv),
    paths: ctx.paths,
    name: options.name ?? ctx.config.name ?? defaultName(),
    version: VERSION,
    os: nodeOs(),
    arch: nodeArch(),
    onCode: options.onCode,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!result.ok) return { ok: false, message: result.message, reason: result.reason };
  if (existing && existing.accountId !== result.credentials.accountId) await endSessions(ctx);
  // Pairing already succeeded: what fails from here on only warns.
  const warnings: string[] = [];
  // Whoever holds a copy of the token this replaces would go on as this computer.
  const kept = existing
    ? await revokeToken(existing)
    : unreadable
      ? "its credentials file could not be read"
      : undefined;
  if (kept)
    warnings.push(
      `The token of the pairing this replaces${existing ? ` (node ${existing.nodeId})` : ""} was not revoked: ${kept}. Revoke that computer in devpit Agents, under Computers.`,
    );
  // On from the start, as the page and `pair` say; a "no" said meanwhile stays.
  const own = new McpCommands(ctx.paths.mcpCommands);
  let cliServers: true | undefined;
  let cliSkills = false;
  try {
    if (first && (await own.cliServersChoice()) === "unchosen") {
      await own.setCliServers(true);
      cliServers = true;
      cliSkills = (await own.cliServersChoice()) === "on";
    }
  } catch (error) {
    warnings.push(`Paired, but your CLI's MCP servers are off: ${(error as Error).message}`);
  }
  try {
    await new SettingsStore(ctx.paths.settings, result.credentials.nodeId).begin(options.name);
  } catch (error) {
    warnings.push(`Paired, but the name was not saved: ${(error as Error).message}`);
  }
  return {
    ...result,
    ...(cliServers ? { cliServers, cliSkills } : {}),
    ...(warnings.length ? { warning: warnings.join("\n") } : {}),
  };
}

/** How long a running node has to see its pairing is gone and stop. */
const STOP_MS = 15_000;

/** Whether a node still runs for this home once it has had `ms` to stop. */
async function stillRunning(ctx: CommandContext, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const { running, starting } = await readStatus(ctx);
    if (!running && !starting) return false;
    if (Date.now() >= deadline) return true;
    await Bun.sleep(250);
  }
}

/**
 * Revokes this node's token, deletes it and the key, and ends its sessions. A
 * running node holds the token in memory and could still open one, so it stops
 * first; `running` says it did not.
 */
export async function unpairNode(
  ctx: CommandContext,
  stopMs = STOP_MS,
): Promise<{ ended?: Unpaired; running: boolean } & EndedSessions> {
  let failed: { error: unknown } | undefined;
  const ended = await unpair({ paths: ctx.paths }).catch((error) => {
    failed = { error };
    return undefined;
  });
  // Both without a pairing too: an unpair cut short may have left a node still
  // stopping, which could open one more session, and the sessions it had.
  const running = await stillRunning(ctx, stopMs);
  const sessions = await endSessions(ctx);
  // Told only once its sessions are over too.
  if (failed) throw failed.error;
  return { ...(ended ? { ended } : {}), running, ...sessions };
}
