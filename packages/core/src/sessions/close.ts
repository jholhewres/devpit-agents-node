import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  alive,
  endProcesses,
  gone,
  matching,
  type Proc,
  processes,
  rootOf,
  treeOf,
} from "../processes.ts";
import type { Tmux } from "./tmux.ts";

/** The CLI's input line: its prompt sign and what is typed after it, alone or inside a box. */
const INPUT = /^[\s│|]*[❯›>](?:\s+(.*?))?[\s│|]*$/u;

/** Whether the CLI's input holds `text` and nothing else, as its screen shows. */
export function inputHolds(screen: string[], text: string): boolean {
  // The last one: above it are prompts sent before, drawn the same way.
  const line = screen.findLast((l) => INPUT.test(l));
  return line !== undefined && (INPUT.exec(line)?.[1] ?? "") === text;
}

/**
 * Types `/exit` into the CLI and sends it only when the input then holds
 * exactly that: with something the operator left half-written, the Enter would
 * send it as a prompt. False when it was not sent.
 */
async function typeExit(tmux: Tmux, name: string): Promise<boolean> {
  await tmux.paste(name, "/exit");
  for (let tries = 0; tries < 10; tries++) {
    await Bun.sleep(100);
    if (!inputHolds(await tmux.screen(name), "/exit")) continue;
    await tmux.keys(name, "Enter");
    return true;
  }
  return false;
}

/** The variable that names a session's own folder, in everything its CLI starts. */
export const SESSION_DIR = "DEVPIT_SESSION_DIR";

/**
 * What a session started that is no longer in its tree: a daemon the operator
 * wanted, or something an agent detached. Found by the session's folder in its
 * environment, so only on Linux, and not one that cleared it.
 */
export function leftBy(dir: string): Promise<Proc[]> {
  return matching("environ", (entries) => entries.includes(`${SESSION_DIR}=${dir}`));
}

/** What closed sessions of this node left running. */
export async function leftRunning(sessionsDir: string): Promise<Proc[]> {
  const start = `${SESSION_DIR}=${join(sessionsDir, "/")}`;
  const dirs = new Map<number, string>();
  const found = await matching("environ", (entries, pid) => {
    const entry = entries.find((e) => e.startsWith(start));
    if (entry) dirs.set(pid, entry.slice(SESSION_DIR.length + 1));
    return entry !== undefined;
  });
  const left: Proc[] = [];
  // A session's folder goes when it ends.
  for (const p of found)
    if (!(await stat(dirs.get(p.pid) ?? "").catch(() => undefined))) left.push(p);
  return left;
}

export type CloseOptions = {
  /** The CLI may leave by itself: it sits idle at its prompt. */
  exit?: boolean;
  /** The session's folder, to find what left its tree. */
  dir?: string;
  /** The node no longer allows the session: what left its tree is ended too. */
  revoked?: boolean;
  exitMs?: number;
  termMs?: number;
};

export type Closed = {
  /** Ran even after SIGKILL, such as another account's. */
  stuck: Proc[];
  /** Left its tree before, and left running. */
  left: Proc[];
};

/**
 * Closes a session's pane and everything that runs in it. The CLI leaves by
 * itself when it may, is asked to (SIGTERM), and then is made to (SIGKILL);
 * nothing in its tree outlives it.
 */
export async function closePane(
  tmux: Tmux,
  name: string,
  options: CloseOptions = {},
): Promise<Closed> {
  const pane = await tmux.pane(name);
  const pid = pane?.pid;
  const all = processes();
  // The process of a dead pane is gone: one with its pid is someone else's.
  const taken = pane?.dead && pid !== undefined && all.has(pid);
  const root = pid !== undefined && !taken ? (rootOf(pid) ?? { pid, started: "" }) : undefined;
  const found = new Map<string, Proc>();
  /** Adds what runs in it now: a process whose parent ended is found only by having been seen. */
  const look = () => {
    if (root) for (const p of treeOf(root)) found.set(`${p.pid} ${p.started}`, p);
  };
  look();
  let stuck: Proc[] = [];
  if (root && found.size) {
    if (options.exit && !pane?.dead && (await typeExit(tmux, name).catch(() => false))) {
      const deadline = Date.now() + (options.exitMs ?? 5000);
      while (Date.now() < deadline && alive([...found.values()]).some((p) => p.pid === root.pid)) {
        look();
        await Bun.sleep(100);
      }
    }
    look();
    const seen = [...found.values()];
    // The pane's shell goes last: its end would take the terminal from a CLI still saving.
    stuck = await endProcesses(
      seen.filter((p) => p.pid !== root.pid),
      options.termMs ?? 5000,
    );
    const shell = seen.filter((p) => p.pid === root.pid);
    if ((await gone(shell, 500)).length) stuck.push(...(await endProcesses(shell, 500)));
  }
  await tmux.kill(name);
  if (!options.dir) return { stuck, left: [] };
  let left = await leftBy(options.dir);
  // Again, as one may start another while it is ended.
  for (let round = 0; options.revoked && left.length && round < 3; round++) {
    await endProcesses(left, options.termMs ?? 5000);
    left = await leftBy(options.dir);
  }
  return { stuck, left };
}
