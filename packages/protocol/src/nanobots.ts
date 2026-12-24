import { z } from "zod";
import { canonicalJson } from "./approvals.ts";
import {
  cliProfiles,
  cliToken,
  entityId,
  jsonValue,
  label,
  message,
  PROTOCOL_MAJOR,
} from "./envelope.ts";
import { nanobotField as field, nanobotFieldName as fieldName } from "./mcp.ts";
import {
  agentScope,
  agentType,
  cliName,
  connections,
  errorInfo,
  mcpProfile,
  projectRef,
  workspaceRef,
} from "./messages.ts";
import {
  nanobotLimits,
  nanobotMission,
  signedMissionTools,
  signedNanobotOperation,
} from "./nanobot-policy.ts";

export * from "./nanobot-policy.ts";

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
 * one with `web` that also has items or answers is refused
 * (`web_with_private`), never run without one of them.
 */
export const nanobotTools = z.object({
  /** Search the web and open its pages. Only to a node that announces `nanobots.web`. */
  web: z.literal(true).optional(),
  /** With `web`: only what was published since then is wanted. */
  since: z.iso.datetime().optional(),
});

/** At a limit the run hands over what it has and `nanobot.done` says which one. */
export const NANOBOT_LIMITS: z.infer<typeof nanobotLimits> = {
  calls: 20,
  seconds: 600,
  tokens: 200_000,
};

/** Of what a run wrote, the most `nanobot.done` brings back as `partial`. */
export const NANOBOT_PARTIAL_CHARS = 4000;

/**
 * Since 1.2, only to a node that announces `nanobots.agent`: the run is its
 * agent's, in a conversation of its own that nothing keeps. It has that agent's
 * prompt, MCP servers and scope, the devpit MCP with the category `nanobot` (no
 * tool), and the connections chosen for it. It brings no `items` or `answers`
 * (the node refuses one that does, `agent_with_items`): it never
 * asks, and says `unable` when it cannot do the job.
 */
export const nanobotAgent = z.object({
  id: entityId,
  type: agentType,
  name: label(128).pipe(z.string().min(1)),
  /** The agent's role prompt, put before the job. */
  prompt: text(32_000),
  cliProfiles: cliProfiles.optional(),
  scope: agentScope.optional(),
  mcp: mcpProfile.default({ servers: [], loadCliServers: false }),
  /** The relay's servers for the chosen connections alone, each with a token for this run. */
  connections: connections.optional(),
  workspace: workspaceRef.optional(),
  /** Only after negotiating nanobots.mission. Never accept hydrated content from an edit. */
  mission: nanobotMission
    .safeExtend({
      project: projectRef.required().optional(),
      context: text(6000).optional(),
    })
    .refine((m) => m.projectId === m.project?.id && (!m.context || m.memory || !!m.project))
    .optional(),
  /** Only to a node that announces `nanobots.approved_tools`, for the mission's tools that need it. */
  missionTools: signedMissionTools.optional(),
});

/**
 * Since 1.2: a node that announces it tells a run's attempts apart by `attemptId`. Any other
 * drops the field, says none back, and refuses an approval whose `orderDigest` covers it.
 */
export const NANOBOTS_ATTEMPTS = "nanobots.attempts";

/**
 * Cloud → node: one run. Sent again with the same `runId` and as many `answers`
 * it is the same work: the node goes on with it, or sends its `nanobot.done` again.
 * With an `attemptId` that holds for the same attempt alone; another one runs anew.
 */
export const nanobotStart = message("nanobot.start", {
  runId: entityId,
  /**
   * Only to a node that announces `nanobots.attempts`: this attempt's own, never used again in
   * its run. An order sent again because nothing was heard of it keeps it.
   */
  attemptId: entityId.optional(),
  nanobot: z.object({ id: entityId, name: label(128) }),
  /** Since 1.2, the CLI that runs it: Claude Code when not said. Another only to a node whose `engine` for it has `nanobots`. */
  cli: cliName.optional(),
  /** Left out only with another `cli` than Claude Code: that one's own default. */
  model: cliToken.optional(),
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
  /** Those of a run with `tools` or `agent`; one left out is the node's own (`NANOBOT_LIMITS`). */
  limits: nanobotLimits.partial().optional(),
  /** Since 1.2, to a node that announces `nanobots.agent`: the run is this agent's. */
  agent: nanobotAgent.optional(),
  /** Only with nanobots.operation: one fixed operation, no model or tool access. */
  operation: signedNanobotOperation.optional(),
});

/**
 * What an approval of a mission's tools covers of its order, as the text whose SHA-256 is
 * `orderDigest`: all of it but the envelope and the approval itself. Both sides read the order
 * by its schema first, so a default or a trimmed text gives both the same. Throws for no order.
 */
export function missionOrderText(
  order: Omit<z.input<typeof nanobotStart>, "v" | "type" | "id" | "re">,
): string {
  const { v, type, id, re, agent, ...rest } = nanobotStart.parse({
    ...order,
    v: PROTOCOL_MAJOR,
    type: "nanobot.start",
  });
  return canonicalJson({ ...rest, agent: agent && { ...agent, missionTools: undefined } });
}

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
  /** Since 1.2, only from an agent's run: it found it cannot do the job, and why. */
  z.object({ kind: z.literal("unable"), reason: text(2000) }),
]);

/** Node → cloud: how a run ended. `limit` is no end: the node has no room, so send it again later. */
export const nanobotDone = message("nanobot.done", {
  runId: entityId,
  /** The attempt that ended, when its order named one. */
  attemptId: entityId.optional(),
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
  /**
   * Since 1.2, from an agent's run that was cancelled or came to a limit: the
   * end of what it wrote so far, plain text. Data.
   */
  partial: text(NANOBOT_PARTIAL_CHARS).optional(),
  /** The limits a run with `tools` or `agent` came to: its result may not be all there is. */
  reached: z
    .array(z.enum(["calls", "seconds", "tokens"]))
    .max(3)
    .optional(),
  /**
   * The tools a run called and how often, never with what or what they said:
   * `web_search`, `web_open`, or an MCP server's own name for its tool, and then
   * since 1.2 the server's. A call with no answer counts as failed.
   *
   * With an `attemptId`, a mission that began always says them, `[]` when it made no call.
   * Without them it did not begin in this process of the node, or, with no `attemptId`, it is
   * not known.
   */
  calls: z
    .array(
      z.object({
        tool: toolName,
        server: z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,64}$/)
          .optional(),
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
export type NanobotAgent = z.infer<typeof nanobotAgent>;
