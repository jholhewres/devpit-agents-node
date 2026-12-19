import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";

const count = z.number().int().min(0);
/** What the node itself costs and what it runs. Counts and numbers only, never a path or a command. */
export const nodeRuntime = z.object({
  memoryBytes: count,
  /** Since the last look; 100 is one core in full. */
  cpuPercent: z.number().min(0),
  threads: count.optional(),
  openFiles: count.optional(),
  /** How late the node's own timers ran since the last look. */
  loopDelayMs: z.object({ p99: z.number().min(0), max: z.number().min(0) }),
  sessionsByState: z.object({ starting: count, busy: count, idle: count, waiting: count }),
  /** What waits to start, by priority. */
  queue: z.object({ operator: count, agent: count, schedule: count, background: count }),
  /** What the node is short of now. */
  pressure: z
    .array(z.enum(["memory", "load", "tmux", "disk"]))
    .max(8)
    .optional(),
});
export type NodeRuntime = z.infer<typeof nodeRuntime>;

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
  /** What the node itself costs, as of its last look. */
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
