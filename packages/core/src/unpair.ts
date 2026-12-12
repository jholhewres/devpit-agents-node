import { rm } from "node:fs/promises";
import { PAIRING_PATHS } from "@devpit/protocol";
import { cloudEndpoint } from "./config.ts";
import { type Credentials, loadCredentials } from "./credentials.ts";
import type { NodePaths } from "./paths.ts";

export type Unpaired = {
  nodeId?: string;
  /** Whether the cloud no longer takes this node's token. */
  revoked: boolean;
  /** Why it may still take it. */
  reason?: string;
};

/**
 * Ends this node's pairing: asks the cloud to revoke its token, then deletes
 * the token, the node's key and the approvals here whatever it answered. Undefined when there
 * was no pairing.
 */
export async function unpair(options: {
  paths: NodePaths;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Promise<Unpaired | undefined> {
  const { paths } = options;
  let found: Credentials | undefined;
  let unreadable = false;
  try {
    found = await loadCredentials(paths);
  } catch {
    // Not one this node would use: there is no token to send, and it goes too.
    unreadable = true;
  }
  if (!found && !unreadable) return undefined;
  const result: Unpaired = {
    ...(found ? { nodeId: found.nodeId } : {}),
    revoked: false,
    ...(unreadable ? { reason: "the credentials file could not be read" } : {}),
  };
  if (found) {
    try {
      const answer = await (options.fetch ?? fetch)(
        `${cloudEndpoint(found.cloud).http}${PAIRING_PATHS.revoke}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${found.token}`, "content-type": "application/json" },
          body: "{}",
          redirect: "error",
          signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
        },
      );
      await answer.body?.cancel().catch(() => {});
      // 401: the cloud already refuses this token.
      result.revoked = answer.status === 204 || answer.status === 401;
      if (!result.revoked) result.reason = `the cloud answered ${answer.status}`;
    } catch {
      result.reason = "the cloud could not be reached";
    }
  }
  await rm(paths.credentials, { force: true });
  await rm(paths.privateKey, { force: true });
  await rm(paths.approvals, { force: true });
  await rm(paths.approvalKeys, { force: true });
  return result;
}
