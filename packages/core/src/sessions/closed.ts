import { basename } from "node:path";
import { cliToken } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** The most closed sessions kept; the oldest go first. */
const KEPT = 500;

/** A session's Claude Code profile and where that one keeps its conversations. */
export const sessionLogin = z.object({
  profile: z.string(),
  configDir: z.string(),
  /** A person of a team's: they can write all of `configDir`, so no link in it is followed. */
  apart: z.boolean().optional(),
});
export type SessionLogin = z.infer<typeof sessionLogin>;

const closedSession = z.object({
  accountId: z.string(),
  agentId: z.string(),
  /** Where it ran: the CLI finds a conversation only from its own folder. */
  folder: z.string(),
  cliSessionId: cliToken,
  /** The CLI's own file of the conversation, which stays where the CLI keeps it. */
  transcript: z.string(),
  /** The profile it ran with and its config dir, when the cloud had asked for one. */
  login: sessionLogin.optional(),
  /** Ids of the last messages it took, not to be typed when it opens again. */
  taken: z.array(z.string()).optional(),
  /** Whom it was for, on a team's computer: only they open it again. */
  personId: z.string().optional(),
});
export type ClosedSession = z.infer<typeof closedSession>;

const stored = z.record(z.string(), closedSession);

/** The conversation a transcript holds: its file's name, the same however the path is written. */
export function conversationIn(transcript: string): string {
  return basename(transcript, ".jsonl").toLowerCase();
}

/** What opening a closed session again needs (0600, local): never what was said in it. */
export class ClosedSessions {
  /** Writes one at a time: two sessions may close at once. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string) {}

  private async read(): Promise<Record<string, ClosedSession>> {
    const parsed = stored.safeParse((await readJson(this.path)) ?? {});
    return parsed.success ? parsed.data : {};
  }

  async get(sessionId: string): Promise<ClosedSession | undefined> {
    await this.queue;
    const all = await this.read();
    return Object.hasOwn(all, sessionId) ? all[sessionId] : undefined;
  }

  /** The transcripts of every closed session but `sessionId`. */
  async others(sessionId: string): Promise<string[]> {
    await this.queue;
    const all = await this.read().catch(() => ({}) as Record<string, ClosedSession>);
    return Object.entries(all).flatMap(([id, s]) => (id === sessionId ? [] : [s.transcript]));
  }

  /** Forgets the sessions of a person who left. */
  forget(personId: string): Promise<void> {
    const run = this.queue.then(async () => {
      const all = Object.entries(await this.read());
      const kept = all.filter(([, session]) => session.personId !== personId);
      if (kept.length < all.length)
        await writePrivateFile(this.path, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  keep(sessionId: string, session: ClosedSession): Promise<void> {
    const run = this.queue.then(async () => {
      const valid = closedSession.safeParse(session);
      if (!valid.success) return;
      const all = await this.read().catch(() => ({}) as Record<string, ClosedSession>);
      delete all[sessionId];
      all[sessionId] = valid.data;
      const kept = Object.entries(all).slice(-KEPT);
      await writePrivateFile(this.path, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
    });
    this.queue = run.catch(() => {});
    return run;
  }
}
