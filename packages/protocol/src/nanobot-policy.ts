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
export const missionTool = z
  .string()
  .max(200)
  .regex(/^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/, {
    error: "not a tool's exact name, mcp__SERVER__TOOL",
  })
  // A server's name never doubles its separators, so the rest is the tool's, `__` and all.
  .refine((name) => name.split("__").every(Boolean), {
    error: "not a tool's exact name, mcp__SERVER__TOOL",
  })
  .refine((name) => !/^(devpit|run|composio.*)$/i.test(name.split("__")[1] ?? ""), {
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
const LOOKS = /^(?:count|describe|fetch|find|get|list|lookup|query|read|search|show|view)$/;
/** A second thing it does, or the open web, where what was read could leave. */
const MORE = /^(?:and|or|then|url|urls|web|webpage|website|browser|http|https)$/;

/** What a tool behind another server's name may do besides: `mcp__SERVER__create__get_id`. */
const WRITES = new Set(
  `accept activate add answer append apply approve archive assign attach authenticate authorize ban
  batch block bulk book buy call cancel change charge checkout clear click clone close comment
  commit complete configure connect convert copy create deactivate decline delete deploy destroy
  disable disconnect dismiss drag drop duplicate edit empty enable erase eval evaluate exec
  execute fill finish forget generate grant handoff import increment insert install invite
  invoke issue join kill launch leave link lock login logout mark merge message migrate modify
  mount move mutate mute navigate open patch pause pay pin place play post press propose
  provision publish purchase purge push put react reassign reboot refund register reject release
  remove rename reopen replace reply reset resolve restart restore resume retry revoke rollback
  rotate run save scale schedule sell send set share sign spawn start stop store submit
  subscribe swap switch sync tap terminate toggle transfer transition trigger truncate type
  unarchive unlink unlock unpin unpublish unsubscribe update upgrade upload upsert wipe withdraw
  write`.split(/\s+/),
);

const wordsOf = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, (_, end, next, last) =>
      last ? `${last}_` : `${end}_${next}`,
    )
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/**
 * Whether a tool of the CLI's own servers is named as one that only reads (`mcp__SERVER__TOOL`).
 * Of a tool with `__` in its name, the last part says what it does, and none before it may write.
 */
export function namedAsRead(name: string): boolean {
  if (!missionTool.safeParse(name).success) return false;
  const parts = name.split("__").slice(2).map(wordsOf);
  const last = parts.pop() ?? [];
  const before = parts.flat();
  return (
    LOOKS.test(last[0] ?? "") &&
    ![...before, ...last].some((word) => MORE.test(word)) &&
    !before.some((word) => WRITES.has(word))
  );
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
