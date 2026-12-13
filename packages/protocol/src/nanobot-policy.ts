import { z } from "zod";
import { approvalKeyId, argsDigest } from "./approvals.ts";
import { entityId, instant } from "./envelope.ts";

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
