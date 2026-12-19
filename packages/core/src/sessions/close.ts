import { stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atMost } from "../clock.ts";
import { readJson, writePrivateFile } from "../files.ts";
import {
  alive,
  bootId,
  endHeld,
  endProcesses,
  gone,
  matching,
  type Proc,
  processes,
  type Root,
  rootOf,
  treeOf,
} from "../processes.ts";
import type { Pane, Panes } from "./panes.ts";

/** The CLI's input line: its prompt sign and what is typed after it, alone or inside a box. */
const INPUT = /^[\s│|]*[❯›>](?:\s+(.*?))?[\s│|]*$/u;

/** Whether the CLI's input holds `text` and nothing else, as its screen shows. */
export function inputHolds(screen: string[], text: string): boolean {
  // The last one: above it are prompts sent before, drawn the same way.
  const line = screen.findLast((l) => INPUT.test(l));
  return line !== undefined && (INPUT.exec(line)?.[1] ?? "") === text;
}

/** A side of the box the CLI draws its input in. */
const RULE = /^[\s╭╰]*─{8,}/u;

/** The input while its next text runs as a shell command. */
const SHELL = /^[\s│|]*!(?:\s|$)/u;
/** What the CLI itself writes in an empty input: an example before its first prompt, or of its queue. */
const OWN_WORDS = /^(?:Try "[^"]*"|Press up to edit queued messages)$/;

/** What the CLI's input holds, whether it works or not; undefined when its box is not on the screen. */
export function inputText(screen: string[]): string | undefined {
  return boxed(screen)?.text;
}

function boxed(screen: string[]): { text: string; below: string[] } | undefined {
  // Closed by a rule too: a hint under the box starts as a shell command does.
  const end = screen.findLastIndex((l) => RULE.test(l));
  const at = screen.findLastIndex(
    (l, i) => i < end && (INPUT.test(l) || SHELL.test(l)) && RULE.test(screen[i - 1] ?? ""),
  );
  if (at < 0) return undefined;
  const [row = "", ...more] = screen.slice(at, end);
  const first = SHELL.test(row) ? row.trim() : (INPUT.exec(row)?.[1] ?? "");
  const text = [first, ...more.map((l) => l.trim())].join("\n").trim();
  return { text: OWN_WORDS.test(text) ? "" : text, below: screen.slice(end) };
}

/**
 * What the CLI's input holds while it works on nothing: its box is on the
 * screen, with no word below it of how to stop what runs. Undefined otherwise.
 */
export function inputAtRest(screen: string[]): string | undefined {
  const box = boxed(screen);
  return box?.below.some((l) => /esc to interrupt/i.test(l)) ? undefined : box?.text;
}

/** A long paste as Claude Code 2.1 shows it: "[Pasted text #1 +3 lines]", or with no count for one line. */
const FOLDED = /^[❯›>]\s(\[Pasted text #\d+(?: \+(\d+) lines?)?\])\s*$/u;

/** Whether the CLI may fold `text`: it did from three line breaks or 800 characters up. */
export const mayFold = (text: string): boolean => text.length > 800 || text.split("\n").length > 3;

/** How the input, just pasted into, shows `text` folded; nothing when it shows anything else. */
export function foldOf(screen: string[], text: string): string | undefined {
  if (!mayFold(text) || !inputAtRest(screen)) return undefined;
  const folded = screen.flatMap((row) => FOLDED.exec(row) ?? []);
  const [, shown, lines] = folded;
  if (!shown || Number(lines ?? 0) !== text.split("\n").length - 1) return undefined;
  return inputShows(screen, text, shown) ? shown : undefined;
}

/**
 * Whether the CLI's input, at rest in its box, shows exactly `text`: line by
 * line, broken only where the CLI breaks a line too long for its box. Or the one
 * line it folded that very paste into (`fold`, from `foldOf`): the CLI numbers
 * each paste. The Enter that came before the CLI read its keys one by one is
 * there as one newline at the end.
 */
export function inputShows(screen: string[], text: string, fold?: string): boolean {
  if (!text.trim() || inputAtRest(screen) === undefined) return false;
  const at = screen.findLastIndex((l, i) => INPUT.test(l) && RULE.test(screen[i - 1] ?? ""));
  const end = screen.findIndex((l, i) => i > at && RULE.test(l));
  let rest = text.trimEnd();
  const rows = screen.slice(at, end);
  if (rows.length > 1 && !rows.at(-1)?.trim()) rows.pop();
  const folded = rows.length === 1 && FOLDED.exec(rows[0] ?? "");
  if (folded) return folded[1] === fold;
  for (const [i, row] of rows.entries()) {
    // Under the prompt sign and its space, each line starts two columns in.
    if (!(i ? /^(?:\s{2}|\s*$)/ : /^[❯›>](?:\s|$)/u).test(row)) return false;
    const shown = row.slice(2).trimEnd();
    if (!rest.startsWith(shown)) return false;
    const after = rest.slice(shown.length);
    const line = /^[^\S\n]*\n/.exec(after);
    if (!shown && !line) return false;
    rest = line ? after.slice(line[0].length) : after.replace(/^ +/, "");
  }
  return !rest;
}

/** Whether the CLI says, below its input, that something of its own still runs: a command or a subagent. */
export function worksBehind(screen: string[]): boolean {
  const below = screen.slice(screen.findLastIndex((l) => INPUT.test(l)) + 1);
  return below.some((line) => /\u2193 to manage/.test(line));
}

/**
 * Types `/exit` into the CLI and sends it only when the input then holds
 * exactly that: with something the operator left half-written, the Enter would
 * send it as a prompt. False when it was not sent.
 */
async function typeExit(tmux: Panes, name: string): Promise<boolean> {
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

/** In a session's folder: what it was started with, for the next node. */
export const RECORD = "meta.json";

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
  // A session's record goes when it ends.
  for (const p of found)
    if (!(await stat(join(dirs.get(p.pid) ?? "", RECORD)).catch(() => undefined))) left.push(p);
  return left;
}

export type CloseOptions = {
  /** The CLI may leave by itself: it sits idle at its prompt. */
  exit?: boolean;
  /** Its first process, as last seen: known even while tmux does not answer. */
  roots?: Root[];
  /** The session's folder, to find what left its tree. */
  dir?: string;
  /** The node no longer allows the session: what left its tree is ended too. */
  revoked?: boolean;
  exitMs?: number;
  termMs?: number;
};

export type Closed = {
  /** tmux did not answer, so the session may still be there: close it again. */
  silent: boolean;
  /** Ran even after SIGKILL, such as another account's. */
  stuck: Proc[];
  /** Left its tree before, and left running. */
  left: Proc[];
};

/** In a session's folder: its first process, for whoever ends it while tmux says nothing. */
const ROOT = "root.json";
const keptRoot = z.object({ pid: z.number().int().min(2), started: z.string(), boot: z.string() });

/** Writes down a session's first process, as soon as it is known. */
export function keepRoot(dir: string, { pid, started }: Root): Promise<void> {
  return writePrivateFile(join(dir, ROOT), JSON.stringify({ pid, started, boot: bootId() }));
}

/**
 * The one written down, only a hint: any program of the session can write
 * there. It counts while that very process runs with this folder in its own
 * environment, so on Linux alone.
 */
async function rootKept(dir: string | undefined): Promise<Root[]> {
  if (!dir) return [];
  const kept = keptRoot.safeParse(await readJson(join(dir, ROOT)).catch(() => undefined));
  // A pid from before the computer restarted says nothing about this one.
  if (!kept.success || !kept.data.boot || kept.data.boot !== bootId()) return [];
  const { pid, started } = kept.data;
  return (await leftBy(dir)).filter((p) => p.pid === pid && p.started === started);
}

/** A pane's process, while it runs: a dead pane's pid may be any other program's by now. */
export function paneRoot(pane: Pane | undefined): Root[] {
  const root = pane && !pane.dead && pane.pid !== undefined ? rootOf(pane.pid) : undefined;
  return root ? [root] : [];
}

/** The first process of each pane of a session, by what tmux says and what was known. */
function rootsOf(panes: Pane[], known: Root[]): Root[] {
  const all = processes();
  const roots = new Map(known.map((root) => [root.pid, root]));
  for (const { pid, dead } of panes) {
    // The process of a dead pane is gone: one with its pid is someone else's.
    if (pid === undefined || roots.has(pid) || (dead && all.has(pid))) continue;
    roots.set(pid, rootOf(pid) ?? { pid, started: "" });
  }
  return [...roots.values()];
}

/**
 * Closes a session and everything that runs in it, in whatever pane. The CLI
 * leaves by itself when it may, is asked to (SIGTERM), and then is made to
 * (SIGKILL); nothing in its tree outlives it.
 */
export async function closePane(
  tmux: Panes,
  name: string,
  options: CloseOptions = {},
): Promise<Closed> {
  // With its first process known, what must end does not wait for a tmux that is stuck.
  const asked = tmux.panesOf(name);
  const panes = await (options.roots?.length ? atMost(2000, asked) : asked);
  const roots = rootsOf(panes ?? [], options.roots ?? []);
  const shells = new Set(roots.map((r) => r.pid));
  const found = new Map<string, Proc>();
  /** Adds what runs in it now: a process whose parent ended is found only by having been seen. */
  const look = () => {
    const all = processes();
    for (const root of roots)
      for (const p of treeOf(root, all)) found.set(`${p.pid} ${p.started}`, p);
  };
  look();
  let stuck: Proc[] = [];
  if (found.size) {
    if (
      options.exit &&
      panes?.[0]?.dead === false &&
      (await typeExit(tmux, name).catch(() => false))
    ) {
      const deadline = Date.now() + (options.exitMs ?? 5000);
      while (Date.now() < deadline && alive([...found.values()]).some((p) => shells.has(p.pid))) {
        look();
        await Bun.sleep(100);
      }
    }
    look();
    const seen = [...found.values()];
    // A pane's shell goes last: its end would take the terminal from a CLI still saving.
    stuck = await endProcesses(
      seen.filter((p) => !shells.has(p.pid)),
      options.termMs ?? 5000,
    );
    const last = seen.filter((p) => shells.has(p.pid));
    if ((await gone(last, 500)).length) stuck.push(...(await endProcesses(last, 500)));
  }
  // Not while its panes are unknown: what runs in the others would be lost with them.
  const silent = panes === undefined || !(await tmux.kill(name));
  const { dir } = options;
  if (!dir) return { silent, stuck, left: [] };
  if (!options.revoked) return { silent, stuck, left: await leftBy(dir) };
  // With what they started and their terminal sessions, where one may have hidden the folder.
  const trees = async () => {
    const left = await leftBy(dir);
    const all = processes();
    return [...new Map(left.flatMap((p) => treeOf(p, all)).map((p) => [p.pid, p])).values()];
  };
  const firm = await endProcesses(await trees(), options.termMs ?? 5000);
  // Asked once: one that answered by starting again is not asked twice.
  const deaf = await endHeld(trees);
  const still = new Map(alive([...stuck, ...firm, ...deaf]).map((p) => [p.pid, p]));
  return { silent, stuck: [...still.values()], left: await leftBy(dir) };
}

export type CloseLoop = {
  /** Between one round and the next. */
  everyMs: number;
  /** Whether to leave it as it is, after a round that closed nothing for sure. */
  leave: (round: number) => boolean;
  /** The first round did not close it. */
  onSilent?: () => void;
  onError?: (error: Error) => void;
};

/**
 * Closes a session until tmux confirms it is gone. Its processes are ended in
 * the first round whatever tmux does; undefined when it was left unconfirmed.
 */
export async function closeSurely(
  tmux: Panes,
  name: string,
  options: CloseOptions,
  loop: CloseLoop,
): Promise<Closed | undefined> {
  let roots = [...(await rootKept(options.dir)), ...(options.roots ?? [])];
  for (let round = 1; ; round++) {
    const closed = await closePane(tmux, name, { ...options, roots }).catch((error: Error) => {
      loop.onError?.(error);
      return undefined;
    });
    if (closed && !closed.silent) return closed;
    // Its processes are gone: from now on that pid may be any other program's.
    if (closed && !closed.stuck.length) roots = [];
    if (round === 1) loop.onSilent?.();
    if (loop.leave(round)) return undefined;
    await Bun.sleep(loop.everyMs);
    if (loop.leave(round)) return undefined;
  }
}
