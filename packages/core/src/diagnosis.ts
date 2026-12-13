import { rm } from "node:fs/promises";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";

const stored = z.object({ until: z.iso.datetime() });

export const DIAGNOSIS_MINUTES = { default: 30, max: 24 * 60 } as const;

/**
 * The operator's wish for a closer log (0600, local), which ends by itself. A
 * running node takes it up without being started again, and one started meanwhile
 * goes on with it. The closer log has no text typed, shown or run either.
 */
export class Diagnosis {
  constructor(private readonly path: string) {}

  /** Until when the log is closer; undefined when it is not. Read on every call. */
  async until(): Promise<Date | undefined> {
    const { data } = stored.safeParse(await readJson(this.path).catch(() => undefined));
    const until = data && new Date(data.until);
    // A file nobody but this command writes; one with a later end was not written by it.
    const latest = Date.now() + DIAGNOSIS_MINUTES.max * 60_000;
    return until && until.getTime() > Date.now() && until.getTime() <= latest ? until : undefined;
  }

  async start(minutes: number): Promise<Date> {
    const until = new Date(Date.now() + minutes * 60_000);
    await writePrivateFile(this.path, `${JSON.stringify({ until: until.toISOString() })}\n`);
    return until;
  }

  async stop(): Promise<void> {
    await rm(this.path, { force: true });
  }
}
