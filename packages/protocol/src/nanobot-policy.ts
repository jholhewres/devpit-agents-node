import { z } from "zod";
import { approvalKeyId, argsDigest } from "./approvals.ts";
import { entityId, instant, typedText } from "./envelope.ts";
import { missionToolOf } from "./tool-words.ts";

/** nanobots.mission v1. Only the server can hydrate project paths and memory. */
const documentName = z
  .string()
  .max(240)
  .regex(
    /^(?:(?:\.claude|\.agents)\/skills\/[A-Za-z0-9_-]+\/SKILL\.md|(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:md|txt))$/,
  );
export const missionTool = z
  .string()
  .max(200)
  .regex(/^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/)
  .refine(
    (name) => missionToolOf(name) !== undefined,
    "Not mcp__SERVER__TOOL of a server that a mission may use",
  );
export const nanobotMission = z
  .object({
    skill: typedText(3000).trim().min(1),
    restrictions: typedText(1500).trim().min(1),
    memory: z.boolean(),
    projectId: entityId.optional(),
    files: z.array(documentName).max(5),
    tools: z.array(missionTool).max(12),
  })
  .strict()
  .refine((m) => !m.files.length || !!m.projectId, "Documents require a linked project");
export type NanobotMission = z.infer<typeof nanobotMission>;

/**
 * Since 1.2: a node that announces it lets a mission read with exact tools of the CLI's own
 * remote servers. The cloud then sends that agent's `mcp.loadCliServers` and `cliServersOff`.
 */
export const NANOBOTS_CLI_READS = "nanobots.cli_reads";

/** nanobots.operation v1: names from the node's catalog, never executable text. */
const alias = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const nanobotOperation = z
  .object({ action: alias, target: alias, revision: argsDigest })
  .strict();
export type NanobotOperation = z.infer<typeof nanobotOperation>;
export const nanobotSelection = nanobotOperation.extend({ nodeId: entityId });

export const nanobotLimits = z.object({
  calls: z.number().int().min(1).max(60),
  seconds: z.number().int().min(30).max(600),
  tokens: z.number().int().min(1000).max(500_000),
});
export const nanobotBudgets = nanobotLimits
  .extend({
    maxAttempts: z.number().int().min(1).max(3),
    maxQuestions: z.number().int().min(0).max(5),
  })
  .partial()
  .strict();

/** An operator-approved selection authorizes one run on one computer, for five minutes. */
export const nanobotOperationGrant = nanobotSelection
  .extend({
    kind: z.literal("nanobot.operation"),
    runId: entityId,
    nanobotId: entityId,
    agentId: entityId,
    seconds: nanobotLimits.shape.seconds,
    issuedAt: instant,
    expiresAt: instant,
  })
  .refine(({ issuedAt, expiresAt }) => {
    const span = Date.parse(expiresAt) - Date.parse(issuedAt);
    return span > 0 && span <= 300_000;
  });
export type NanobotOperationGrant = z.infer<typeof nanobotOperationGrant>;
export const signedNanobotOperation = z
  .object({
    grant: nanobotOperationGrant,
    keyId: approvalKeyId,
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict();
