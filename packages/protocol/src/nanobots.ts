import { z } from "zod";
import { cliToken, entityId, jsonValue, label, message } from "./envelope.ts";
import { errorInfo } from "./messages.ts";

/**
 * Since 1.2, for a node that announces `nanobots`. The cloud
 * collects from the operator's connections and keeps the state; the node only
 * reasons over what was collected, in a process of its own with no tools, no
 * MCP, no memory and no folder of the operator's.
 */

const text = (max: number) => z.string().max(max);
/** A name the items of a result are read by. */
const fieldName = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const field = z.object({ name: fieldName, about: label(200) });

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

/**
 * The agents' NanoBot tools, all answered by the cloud. Apart from `TOOLS`
 * until a node runs NanoBots: no agent is offered one before.
 */
const categories = ["assistant", "technical", "normal"] as const;
const words = z.array(z.string().min(1).max(80)).max(20).optional();
export const NANOBOT_TOOLS = {
  nanobot_list: {
    categories,
    data: true,
    description:
      "The NanoBots you may use and the connections one can read: their connectionId and reading tools.",
    args: z.object({}).strict(),
  },
  nanobot_run: {
    categories,
    data: false,
    description: "Run a NanoBot now. Its result or its question reaches you when it is done.",
    args: z.object({ nanobotId: entityId }).strict(),
  },
  nanobot_answer: {
    categories,
    data: false,
    description: "Answer the question a NanoBot's run waits on.",
    args: z.object({ runId: entityId, answer: z.string().min(1).max(4000) }).strict(),
  },
  nanobot_result: {
    categories,
    data: true,
    description: "What a NanoBot's run brought.",
    args: z.object({ runId: entityId }).strict(),
  },
  nanobot_propose: {
    categories,
    data: false,
    description:
      "Propose a NanoBot: a small robot with one job that reads outside services on its own and brings you only the result or a question. Use a connectionId and a reading tool from nanobot_list. In args, {{since}} (ISO), {{since_unix}} (seconds) or {{since_date}} (a day) become the moment of its last reading. It is a draft: nothing runs until the operator confirms it in the web.",
    args: z
      .object({
        name: z.string().min(1).max(60),
        instruction: z.string().min(1).max(4000),
        /** The caller when absent; only the Assistant may name others. */
        agentIds: z.array(entityId).min(1).max(8).optional(),
        reads: z
          .array(
            z
              .object({
                connectionId: entityId,
                tool: z.string().min(1).max(128),
                args: z
                  .record(z.string().max(128), jsonValue)
                  .refine((args) => JSON.stringify(args).length <= 8000, {
                    message: "args are too large",
                  })
                  .optional(),
              })
              .strict(),
          )
          .min(1)
          .max(5),
        keepWords: words,
        skipWords: words,
        fields: z.array(field).max(12).optional(),
        askHours: z.number().int().min(1).max(168).optional(),
        /** As `schedule_create` takes it, checked by the cloud; null or absent: only when asked. */
        rhythm: z.record(z.string(), jsonValue).nullish(),
        timezone: z.string().min(1).max(64).optional(),
      })
      .strict(),
  },
} as const;

export type NanobotStart = z.infer<typeof nanobotStart>;
export type NanobotDone = z.infer<typeof nanobotDone>;
export type NanobotOutcome = z.infer<typeof nanobotOutcome>;
