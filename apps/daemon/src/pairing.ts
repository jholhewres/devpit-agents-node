import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  closePane,
  loadCredentials,
  type PairingCode,
  type PairResult,
  pair,
  privateDir,
  resolveCloud,
  SettingsStore,
  Tmux,
  tmuxSocketFor,
  type Unpaired,
  unpair,
} from "@devpit/node-core";
import { readStatus } from "./commands/status.ts";
import type { CommandContext } from "./context.ts";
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
  | (Extract<PairResult, { ok: true }> & { warning?: string })
  | { ok: false; message: string };

/** Ends this node's sessions: they belong to the pairing that opened them. */
async function endSessions(ctx: CommandContext): Promise<number> {
  const tmux = new Tmux(tmuxSocketFor(ctx.paths.home), join(ctx.paths.home, "tmux.conf"));
  const names = (await tmux.list().catch(() => [])).filter((name) => name.startsWith("dp-"));
  await Promise.all(
    names.map(async (name) => {
      const dir = join(ctx.paths.sessions, name.slice("dp-".length));
      await closePane(tmux, name, { dir, revoked: true });
      await rm(dir, { recursive: true, force: true });
    }),
  );
  // The sessions closed before belong to that pairing too.
  await rm(ctx.paths.closedSessions, { force: true });
  return names.length;
}

/** Pairs this computer, for `pair` and the local screen alike. */
export async function pairNode(ctx: CommandContext, options: PairNode): Promise<Paired> {
  let existing: Awaited<ReturnType<typeof loadCredentials>>;
  try {
    existing = await loadCredentials(ctx.paths);
  } catch (error) {
    if (!options.force)
      return {
        ok: false,
        message: `${(error as Error).message}. Use --force to pair this node again.`,
      };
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
  if (!result.ok) return { ok: false, message: result.message };
  if (existing && existing.accountId !== result.credentials.accountId) await endSessions(ctx);
  if (options.name) {
    // Pairing already succeeded: a settings file that cannot take the name only warns.
    try {
      const settings = new SettingsStore(ctx.paths.settings);
      await settings.load();
      await settings.setName(options.name);
    } catch (error) {
      return {
        ...result,
        warning: `Paired, but the name was not saved: ${(error as Error).message}`,
      };
    }
  }
  return result;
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
): Promise<{ ended?: Unpaired; sessions: number; running: boolean }> {
  const ended = await unpair({ paths: ctx.paths });
  // Both without a pairing too: an unpair cut short may have left a node still
  // stopping, which could open one more session, and the sessions it had.
  const running = await stillRunning(ctx, stopMs);
  return { ...(ended ? { ended } : {}), running, sessions: await endSessions(ctx) };
}
