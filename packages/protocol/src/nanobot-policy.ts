import { z } from "zod";
import { approvalKeyId, argsDigest } from "./approvals.ts";
import { entityId, instant, typedText } from "./envelope.ts";

/** nanobots.mission v1. Only the server can hydrate project paths and memory. */
const documentName = z
  .string()
  .max(240)
  .regex(
    /^(?:(?:\.claude|\.agents)\/skills\/[A-Za-z0-9_-]+\/SKILL\.md|(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:md|txt))$/,
  );
/**
 * The server and the tool in `mcp__SERVER__TOOL`: the server's name goes up to the first `__`,
 * and the tool's own may have more, as one behind a gateway does (`mail__read`). No part is empty.
 */
export function missionToolParts(name: string): { server: string; tool: string } | undefined {
  const [prefix, server, ...tool] = name.split("__");
  if (prefix !== "mcp" || !server || !tool.length || tool.includes("")) return undefined;
  return { server, tool: tool.join("__") };
}
export const missionTool = z
  .string()
  .max(200)
  .regex(/^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/)
  .refine((name) => {
    const parts = missionToolParts(name);
    return (
      !!parts &&
      parts.server.length <= 64 &&
      parts.tool.length <= 128 &&
      !/^(devpit|run|composio.*)$/i.test(parts.server)
    );
  }, "Not mcp__SERVER__TOOL of a server that a mission may use");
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
const LOOKS = /^(?:count|describe|fetch|find|get|list|lookup|query|read|search|show|view)$/;
/** A second thing it does, or the open web, where what was read could leave. */
const MORE = /^(?:and|or|then|url|urls|web|webpage|website|browser|http|https)$/;

const wordsOf = (tool: string) =>
  tool
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, (_, end, next, last) =>
      last ? `${last}_` : `${end}_${next}`,
    )
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * Whether a tool of the CLI's own servers is named as one that only reads (`mcp__SERVER__TOOL`).
 * Behind a gateway its own name says it, not what is before it: `search__rebuild` is no search.
 */
export function namedAsRead(name: string): boolean {
  if (!missionTool.safeParse(name).success) return false;
  const tool = missionToolParts(name)?.tool ?? "";
  const [first = ""] = wordsOf(tool.split("__").at(-1) ?? "");
  return LOOKS.test(first) && !wordsOf(tool).some((word) => MORE.test(word));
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
