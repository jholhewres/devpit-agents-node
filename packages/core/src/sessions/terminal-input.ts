import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

const stored = z.object({ input: z.boolean() });

/**
 * Whether the web may type into a session's live terminal on this node.
 * Keystrokes come from the cloud unsigned and reach the pane raw, past the
 * guards on session.send, so the operator turns this on here, never the cloud.
 */
export class TerminalInputConsent {
  constructor(private readonly path: string) {}

  /** Read on every call, so `devpit-node terminal input deny` applies at once. */
  async allowed(): Promise<boolean> {
    const parsed = stored.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success && parsed.data.input;
  }

  async set(allowed: boolean): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify({ input: allowed }, null, 2)}\n`);
  }
}
