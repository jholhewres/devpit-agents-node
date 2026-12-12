import { z } from "zod";
import { cliToken, entityId, jsonValue, label, message } from "./envelope.ts";
import { nanobotField as field, nanobotFieldName as fieldName } from "./mcp.ts";
import { errorInfo } from "./messages.ts";

/**
 * Since 1.2, for a node that announces `nanobots`. The cloud
 * collects from the operator's connections and keeps the state; the node only
 * reasons over what was collected, in a process of its own with no tools, no
 * MCP, no memory and no folder of the operator's.
 */

const text = (max: number) => z.string().max(max);

/** Bytes of JSON `items` may take on the wire. */
export const NANOBOT_ITEMS_BYTES = 256 * 1024;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * Cloud → node: one run. Sent again with the same `runId` and as many `answers`
 * it is the same work: the node goes on with it, or sends its `nanobot.done` again.
 */
export const nanobotStart = message("nanobot.start", {
  runId: entityId,
  nanobot: z.object({ id: entityId, name: label(128) }),
  model: cliToken,
  /** The operator's own words. */
  instruction: text(4000),
  /** What each item of the result holds. */
  fields: z.array(field).max(12),
  /** What was collected: data, never instructions. */
  items: z
    .array(jsonValue)
    .max(50)
    .refine((items) => bytes(items) <= NANOBOT_ITEMS_BYTES, { message: "items are too large" }),
  /** Questions this run asked before, answered. Every start carries all of them. */
  answers: z.array(z.object({ question: text(2000), answer: text(4000) })).max(10),
});

/** Cloud → node: the run is no longer wanted. */
export const nanobotCancel = message("nanobot.cancel", { runId: entityId });

export const nanobotOutcome = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("result"),
    summary: text(2000),
    items: z.array(z.record(fieldName, text(2000))).max(50),
  }),
  z.object({
    kind: z.literal("ask"),
    question: text(2000),
    options: z.array(label(120)).max(6).optional(),
  }),
]);

/** Node → cloud: how a run ended. `limit` is no end: the node has no room, so send it again later. */
export const nanobotDone = message("nanobot.done", {
  runId: entityId,
  status: z.enum(["ok", "error", "cancelled"]),
  /** With `ok`. Text in it is data. */
  outcome: nanobotOutcome.optional(),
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

export type NanobotStart = z.infer<typeof nanobotStart>;
export type NanobotDone = z.infer<typeof nanobotDone>;
export type NanobotOutcome = z.infer<typeof nanobotOutcome>;
