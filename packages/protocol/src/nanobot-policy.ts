import { z } from "zod";
import { approvalKeyId, argsDigest } from "./approvals.ts";
import { cliProfileName, entityId, instant, typedText } from "./envelope.ts";
import {
  type MissionToolClass,
  missionToolClass,
  missionToolParts,
  NOT_FOR_MISSIONS,
} from "./tool-words.ts";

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
  .regex(/^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/, {
    error: "not a tool's exact name, mcp__SERVER__TOOL",
  })
  // A server's name never doubles its separators, so the rest is the tool's, `__` and all.
  .refine(
    (name) => {
      const parts = missionToolParts(name);
      return !!parts && parts.server.length <= 64 && parts.tool.length <= 128;
    },
    { error: "not a tool's exact name, mcp__SERVER__TOOL" },
  )
  .refine((name) => !NOT_FOR_MISSIONS.test(missionToolParts(name)?.server ?? ""), {
    error: "of a server that no mission may use: devpit's own, or a connection's",
  });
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

/**
 * Since 1.2: a node that announces it takes `agent.missionTools`, the operator's approval of
 * the tools of the CLI's own servers whose names do not say whether they change anything
 * (`missionToolClass`: `ask`). Any other node drops it and refuses the mission.
 */
export const NANOBOTS_APPROVED_TOOLS = "nanobots.approved_tools";
/** The longest such an approval lives: it has to arrive within that, not to run. */
export const MISSION_TOOLS_GRANT_MS = 5 * 60_000;

/**
 * The operator's approval, for one attempt of one run: signed by the cloud over
 * `canonicalJson(grant)`. Unknown keys are refused, so what is checked is what was signed.
 */
export const missionToolsGrant = z
  .object({
    kind: z.literal("nanobot.mission_tools"),
    /** This grant's alone: it is good once. Each attempt brings a new one. */
    id: entityId,
    /** What the operator approved, as the cloud keeps it; the same in every run under it. */
    approvalId: entityId,
    runId: entityId,
    nanobotId: entityId,
    agentId: entityId,
    nodeId: entityId,
    /** The CLI profile it runs with, always named: `default` when the order names none. */
    cliProfile: cliProfileName,
    /** All the mission's tools that need it, each by its whole name, and no other. */
    tools: z
      .array(missionTool)
      .min(1)
      .max(12)
      .refine((tools) => new Set(tools).size === tools.length, "The same tool twice"),
    /** The SHA-256, in hex, of `missionOrderText` of the order it goes in. */
    orderDigest: argsDigest,
    issuedAt: instant,
    expiresAt: instant,
  })
  .strict()
  .refine(
    ({ issuedAt, expiresAt }) => {
      const span = Date.parse(expiresAt) - Date.parse(issuedAt);
      return span > 0 && span <= MISSION_TOOLS_GRANT_MS;
    },
    { message: "valid for at most five minutes" },
  );
export type MissionToolsGrant = z.infer<typeof missionToolsGrant>;
export const signedMissionTools = z
  .object({
    grant: missionToolsGrant,
    keyId: approvalKeyId,
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict();
export type SignedMissionTools = z.infer<typeof signedMissionTools>;

/**
 * A mission's tools of the CLI's own servers, by what may be done with them. `configured` are
 * the servers the agent's profile has for that computer: their tools need no approval.
 */
export function missionToolsBy(
  tools: readonly string[],
  configured: readonly string[],
): Record<MissionToolClass, string[]> {
  const by: Record<MissionToolClass, string[]> = { read: [], ask: [], never: [] };
  for (const tool of new Set(tools))
    if (!configured.includes(missionToolParts(tool)?.server ?? ""))
      by[missionToolClass(tool)].push(tool);
  return by;
}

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
