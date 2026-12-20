import { z } from "zod";
import { entityId, label, typedText } from "./envelope.ts";
import { memoryCategory, TOOLS } from "./mcp.ts";

/**
 * Since 1.2: memory kept by the cloud, between two sides that both announce
 * this capability. The node then forwards the `memory_*` tools as `tool.call`,
 * with what only it knows of the caller (`memoryCaller`), and keeps no memory
 * of its own. Without it on either side the node keeps the memory itself and
 * nothing in this file is sent.
 */
export const MEMORY_CLOUD = "memory.cloud";
/**
 * Since 1.2, in `welcome.capabilities`: `memory_save` takes `projectId` and
 * `companyId`. Without it, the node offers neither and refuses them.
 */
export const MEMORY_PLACES = "memory.places";
/** The `memory_save` arguments a node offers only to a cloud that announces `memory.places`. */
export const MEMORY_PLACE_ARGS = ["projectId", "companyId"] as const;

/** The categories of a cloud that keeps the memory: those there were, and how to do something. */
export const cloudMemoryCategory = z.enum([...memoryCategory.options, "howto"]);
export type CloudMemoryCategory = z.infer<typeof cloudMemoryCategory>;

/** What a save may say about itself, besides its text: the cloud checks every word of it. */
const about = {
  /** Short, for the operator's page. */
  title: label(120).optional(),
  /** Words to find it by later, in Portuguese and in English. */
  keywords: z
    .array(label(40).pipe(z.string().min(1)))
    .max(12)
    .optional(),
  /** The operator's exact words, when they said it: the cloud looks for them in the chat. */
  quote: typedText(500).optional(),
};

/**
 * What the `memory_*` tools take when the cloud answers them, in place of their
 * args in `TOOLS`: the same, and more.
 */
export const cloudMemoryArgs = {
  memory_search: TOOLS.memory_search.args.extend({ category: cloudMemoryCategory.optional() }),
  memory_save: TOOLS.memory_save.args.extend({
    category: cloudMemoryCategory,
    ...about,
    /** With `scope: project`, one of the agent's projects; without it, the task's. */
    projectId: entityId.optional(),
    /** With `scope: company`, a company of one of the agent's projects. */
    companyId: entityId.optional(),
  }),
  memory_update: TOOLS.memory_update.args.extend({
    category: cloudMemoryCategory.optional(),
    ...about,
  }),
  memory_forget: TOOLS.memory_forget.args,
  /** With `id`, one memory whole. */
  memory_context: TOOLS.memory_context.args.extend({ id: entityId.optional() }),
} as const;
export type CloudMemoryTool = keyof typeof cloudMemoryArgs;

/** The tools a cloud that keeps the memory answers, by name. */
export const isCloudMemoryTool = (name: string): name is CloudMemoryTool =>
  Object.hasOwn(cloudMemoryArgs, name);

/** The only `memory_*` call a node keeps while it cannot reach the cloud, and how many. */
export const MEMORY_SAVES_KEPT = 100;
/** How long after it was made a kept save is still taken. */
export const MEMORY_SAVE_KEPT_HOURS = 24;

/**
 * What only the node knows of the process that calls a `memory_*` tool, sent
 * with its `tool.call`, and with a session's `report`, which the cloud keeps in
 * its project's memory. The node fills it, never the model.
 */
export const memoryCaller = z.object({
  /**
   * Whether its CLI conversation read something from outside: a page, a
   * service, a server of others, a NanoBot's result. `false` only when the node
   * knows every tool the conversation called and none of them is such: it means
   * "no outside source known", not "safe". Absent counts as true.
   */
  outside: z.boolean().optional(),
  /** A session's folder is inside its project's: it may read and write what the project knows. */
  project: z.boolean().optional(),
});
export type MemoryCaller = z.infer<typeof memoryCaller>;

/** Characters each part of `memoryBlock` may take. */
export const MEMORY_BLOCK_CHARS = { always: 1_200, fresh: 2_800, whole: 2_800 } as const;

/**
 * What a turn or a session starts with, put together by the cloud. A node that
 * gets it adds nothing of its own memory.
 */
export const memoryBlock = z.object({
  /**
   * The operator's own standing words and what they pinned. They go with the
   * process's instructions, in the same order each time, so its CLI's cache holds.
   */
  always: z.string().max(MEMORY_BLOCK_CHARS.always).optional(),
  /** What this CLI conversation was not given yet: goes with the input, marked as data. */
  fresh: z.string().max(MEMORY_BLOCK_CHARS.fresh).optional(),
  /**
   * All of it, also what the conversation had: in place of `fresh` when the
   * node begins a new CLI conversation though `cliSessionId` named one.
   */
  whole: z.string().max(MEMORY_BLOCK_CHARS.whole).optional(),
});
export type MemoryBlock = z.infer<typeof memoryBlock>;
