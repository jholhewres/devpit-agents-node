import { basename } from "node:path";
import { cliToken } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** The most closed sessions kept; the oldest go first. */
const KEPT = 500;

const closedSession = z.object({
  accountId: z.string(),
  agentId: z.string(),
  /** Where it ran: the CLI finds a conversation only from its own folder. */
  folder: z.string(),
  cliSessionId: cliToken,
  /** The CLI's own file of the conversation, which stays where the CLI keeps it. */
  transcript: z.string(),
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

  /** Whether another session than `sessionId` was closed in this conversation. */
  async keptByAnother(conversation: string, sessionId: string): Promise<boolean> {
    await this.queue;
    const all = await this.read().catch(() => ({}) as Record<string, ClosedSession>);
    return Object.entries(all).some(
      ([id, s]) => id !== sessionId && conversationIn(s.transcript) === conversation,
    );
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
