import { rm } from "node:fs/promises";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";
import type { NodePaths } from "./paths.ts";

/** What a service keeps of the environment it was installed from, which the app takes over. */
export const KEPT_ENV = [
  "PATH",
  "LANG",
  "DEVPIT_NODE_CLOUD",
  "CLAUDE_CONFIG_DIR",
  "DEVPIT_NODE_HOME",
] as const;

const held = z.object({
  env: z.partialRecord(z.enum(KEPT_ENV), z.string()),
  /** The service this one took the place of, and whether it started by itself. */
  service: z.object({ autostart: z.boolean() }).optional(),
});
/** How the desktop app runs this node, in place of a service. */
export type HeldByApp = z.infer<typeof held>;

/** Undefined while no app holds this node. One that cannot be read throws. */
export async function heldByApp(paths: NodePaths): Promise<HeldByApp | undefined> {
  const found = await readJson(paths.app);
  return found === undefined ? undefined : held.parse(found);
}

export const holdByApp = (paths: NodePaths, how: HeldByApp): Promise<void> =>
  writePrivateFile(paths.app, `${JSON.stringify(how, null, 2)}\n`);

export const letGoByApp = (paths: NodePaths): Promise<void> => rm(paths.app, { force: true });

/** Ended with everything it ran, as the app asked: not to be started again. */
export const EXIT_ENDED = 3;

/** What the app writes on the node's stdin, a line each. */
export type AppAsk = "quit" | "finish" | "stay";

/**
 * Reads what the app that holds this node asks. Its end is the app's, however
 * that came: `gone` is then called, once. Answers how to stop reading, without
 * which the process would not end.
 */
export function listenToApp(
  stdin: ReadableStream<Uint8Array>,
  on: { asked: (ask: AppAsk) => void; gone: () => void },
): () => void {
  const reader = stdin.getReader();
  let over = false;
  const read = async () => {
    const decoder = new TextDecoder();
    let left = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (left + decoder.decode(value, { stream: true })).split("\n");
      left = (lines.pop() ?? "").slice(-64);
      for (const line of lines)
        if (line === "quit" || line === "finish" || line === "stay") on.asked(line);
    }
  };
  const ended = () => {
    if (!over) on.gone();
  };
  void read().then(ended, ended);
  return () => {
    over = true;
    void reader.cancel().catch(() => {});
  };
}
