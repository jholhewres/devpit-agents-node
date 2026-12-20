import { z } from "zod";
import { entityId, message } from "./envelope.ts";

/**
 * Since 1.2, in `hello.capabilities` and `welcome.capabilities`: what a computer
 * keeps of an agent goes once the cloud deleted that agent for good.
 */
export const AGENTS_CLEANUP = "agents.cleanup";
/** The most agents one question names. */
export const MAX_KEPT_AGENTS = 500;

/** Node → cloud, about once a day: the agents it keeps a folder or a conversation of. */
export const agentsKept = message("agents.kept", {
  queryId: entityId,
  agentIds: z.array(entityId).min(1).max(MAX_KEPT_AGENTS),
});

/**
 * Cloud → node: those of them it deleted for good, of this node's account. One
 * that is archived, or that the cloud does not know, is never among them.
 */
export const agentsRemoved = message("agents.removed", {
  queryId: entityId,
  agentIds: z.array(entityId).max(MAX_KEPT_AGENTS),
});

export type AgentsKept = z.infer<typeof agentsKept>;
export type AgentsRemoved = z.infer<typeof agentsRemoved>;
