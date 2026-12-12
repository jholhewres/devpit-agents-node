import { z } from "zod";
import { cliToken, entityId, jsonValue, label, message } from "./envelope.ts";
import { nanobotField as field, nanobotFieldName as fieldName } from "./mcp.ts";
import { connectionServer, errorInfo } from "./messages.ts";

/**
 * Since 1.2, for a node that announces `nanobots`. The cloud
 * collects from the operator's connections and keeps the state; the node only
 * reasons over what was collected, in a process of its own with no MCP, no
 * memory, no folder of the operator's, and no tools but those the order brings.
 */

const text = (max: number) => z.string().max(max);

/** Bytes of JSON `items` may take on the wire. */
export const NANOBOT_ITEMS_BYTES = 256 * 1024;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** A tool's name as an MCP server gives it. */
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);

/**
 * What a run may use besides its own reasoning; without it, nothing. Web pages
 * may carry instructions, so the run that reads them is given nothing private:
 * one with `web` that also has items, answers or services is refused
 * (`web_with_private`), never run without one of them.
 */
export const nanobotTools = z.object({
  /** Search the web and open its pages. Only to a node that announces `nanobots.web`. */
  web: z.literal(true).optional(),
  /** With `web`: only what was published since then is wanted. */
  since: z.iso.datetime().optional(),
  /**
   * The services' tools this run may call, each one that only reads. `token` is
   * for this run alone. Only to a node that announces `nanobots.services`.
   */
  services: connectionServer.extend({ tools: z.array(toolName).min(1).max(40) }).optional(),
});

/** At a limit the run hands over what it has and `nanobot.done` says which one. */
export const nanobotLimits = z.object({
  calls: z.number().int().min(1).max(60),
  seconds: z.number().int().min(30).max(600),
  tokens: z.number().int().min(1000).max(500_000),
});
export const NANOBOT_LIMITS: z.infer<typeof nanobotLimits> = {
  calls: 20,
  seconds: 600,
  tokens: 200_000,
};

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
  tools: nanobotTools.optional(),
  /** Those of a run with `tools`; one left out is the node's own (`NANOBOT_LIMITS`). */
  limits: nanobotLimits.partial().optional(),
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
  /** The limits a run with `tools` came to: its result may not be all there is. */
  reached: z
    .array(z.enum(["calls", "seconds", "tokens"]))
    .max(3)
    .optional(),
  /**
   * The tools a run called and how often, never with what or what they said:
   * `web_search`, `web_open`, or a service's own name for its tool.
   */
  calls: z
    .array(
      z.object({
        tool: toolName,
        ok: z.number().int().min(0),
        failed: z.number().int().min(0),
      }),
    )
    .max(64)
    .optional(),
});

export type NanobotStart = z.infer<typeof nanobotStart>;
export type NanobotDone = z.infer<typeof nanobotDone>;
export type NanobotOutcome = z.infer<typeof nanobotOutcome>;
export type NanobotTools = z.infer<typeof nanobotTools>;
export type NanobotLimits = z.infer<typeof nanobotLimits>;
