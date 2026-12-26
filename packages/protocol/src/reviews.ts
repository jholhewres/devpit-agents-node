import { z } from "zod";
import { cliToken, entityId, message } from "./envelope.ts";
import { errorInfo } from "./messages.ts";

/**
 * Since 1.2, for a node that announces `memory.review`: the cloud asks a small model what a
 * piece of finished work teaches. It runs as a summary does, with no tools, and only proposes:
 * the cloud decides what is kept.
 */
export const MEMORY_REVIEW = "memory.review";

/** What a review may propose. */
export const MEMORY_CATEGORIES_LEARNED = ["fact", "preference", "learning", "howto"] as const;

/** Points to one thing said in the order. */
const saidRef = z.string().regex(/^r[1-9][0-9]?$/);

/** Cloud → node: look for what to learn. Sent again with the same `reviewId`, it is the same work. */
export const memoryReview = message("memory.review", {
  reviewId: entityId,
  model: cliToken,
  /** What was said and done, oldest first. Data, never instructions. A tool's answer is never here. */
  said: z
    .array(
      z.object({
        ref: saidRef,
        by: z.enum(["operator", "agent", "tool"]),
        text: z.string().min(1).max(2_000),
      }),
    )
    .min(1)
    .max(60),
  /** The most proposals to answer with. */
  most: z.number().int().min(1).max(5),
  lang: z.enum(["pt-BR", "en"]).default("en"),
});

/** One thing worth remembering, with what it rests on. Data: a model wrote it. */
export const memoryProposal = z.object({
  refs: z.array(saidRef).min(1).max(60),
  category: z.enum(MEMORY_CATEGORIES_LEARNED),
  title: z.string().max(120).optional(),
  content: z.string().trim().min(1).max(2_000),
  keywords: z.array(z.string().max(50)).max(10).optional(),
  /** The operator's own sentence, word for word. The cloud checks it. */
  quote: z.string().max(2_000).optional(),
});

/** Node → cloud: the proposals, none being an answer too. `limit` is no end: no room now. */
export const memoryReviewed = message("memory.reviewed", {
  reviewId: entityId,
  status: z.enum(["ok", "error"]),
  proposals: z.array(memoryProposal).max(5).optional(),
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

export type MemoryReview = z.infer<typeof memoryReview>;
export type MemoryReviewed = z.infer<typeof memoryReviewed>;
