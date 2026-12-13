import { z } from "zod";
import { cliToken, entityId, message } from "./envelope.ts";
import { errorInfo } from "./messages.ts";

/**
 * Since 1.2, for a node that announces `memory.summarize`: the cloud asks for a
 * conversation to be summed up, so an agent whose CLI conversation begins
 * again knows where it was. The node runs a small model in a process of its
 * own with no tools, no MCP and no folder of the operator's, as it runs a
 * NanoBot, and gives back only text.
 */
export const MEMORY_SUMMARIZE = "memory.summarize";

/** Characters a summary may take. */
export const SUMMARY_CHARS = 2_000;
/** Characters of one thing said that a summary is made from. */
export const SAID_CHARS = 4_000;

/** Cloud → node: sum a conversation up. Sent again with the same `summaryId`, it is the same work. */
export const memorySummarize = message("memory.summarize", {
  summaryId: entityId,
  model: cliToken,
  /** The summary so far, carried on from. Data. */
  previous: z.string().max(SUMMARY_CHARS).optional(),
  /** What was said since, oldest first. Data, never instructions. */
  said: z
    .array(
      z.object({
        by: z.enum(["operator", "agent", "other"]),
        text: z.string().min(1).max(SAID_CHARS),
      }),
    )
    .min(1)
    .max(60),
  /** The language the summary is written in, as the operator reads it. */
  lang: z.enum(["pt-BR", "en"]).default("en"),
});

/** Node → cloud: the summary, or why there is none. `limit` is no end: the node has no room now. */
export const memorySummarized = message("memory.summarized", {
  summaryId: entityId,
  status: z.enum(["ok", "error"]),
  /** With `ok`. Data: a model wrote it from what people and agents said. */
  summary: z.string().min(1).max(SUMMARY_CHARS).optional(),
  error: errorInfo.optional(),
  usage: z
    .object({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
      costUsd: z.number().min(0).optional(),
    })
    .optional(),
  durationMs: z.number().int().min(0),
});

export type MemorySummarize = z.infer<typeof memorySummarize>;
export type MemorySummarized = z.infer<typeof memorySummarized>;
