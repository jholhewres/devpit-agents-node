import { nodeRuntime } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";

/** What a running node writes for `devpit-node status`; no secrets. */
export const runtimeState = z.object({
  pid: z.number().int(),
  startedAt: z.string(),
  updatedAt: z.string(),
  connection: z.enum(["idle", "connecting", "online", "offline", "refused", "stopped"]),
  nodeId: z.string().optional(),
  /** The version of the node that is running, which an update replaces. */
  version: z.string().max(64).optional(),
  refusedReason: z.string().optional(),
  sessions: z.number().int().min(0),
  turns: z.number().int().min(0),
  /** What the node itself costs, as of its last report. */
  runtime: nodeRuntime.optional(),
});
export type RuntimeState = z.infer<typeof runtimeState>;

export async function readRuntimeState(path: string): Promise<RuntimeState | undefined> {
  const data = await readJson(path).catch(() => undefined);
  const parsed = runtimeState.safeParse(data);
  return parsed.success ? parsed.data : undefined;
}

export async function writeRuntimeState(path: string, state: RuntimeState): Promise<void> {
  await writePrivateFile(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** Whether a process with this pid is alive. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
