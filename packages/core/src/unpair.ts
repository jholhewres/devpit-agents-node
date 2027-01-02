import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { PAIRING_PATHS } from "@devpit/protocol";
import { alone } from "./alone.ts";
import { cloudEndpoint } from "./config.ts";
import { type Credentials, loadCredentials } from "./credentials.ts";
import { sweepParts } from "./files.ts";
import type { NodePaths } from "./paths.ts";

export type Unpaired = {
  nodeId?: string;
  /** Whether the cloud no longer takes this node's token. */
  revoked: boolean;
  /** Why it may still take it. */
  reason?: string;
};

/** Asks the cloud a token belongs to not to take it any more; answers why it still may. */
export async function revokeToken(
  held: Credentials,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<string | undefined> {
  try {
    const answer = await (options.fetch ?? fetch)(
      `${cloudEndpoint(held.cloud).http}${PAIRING_PATHS.revoke}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${held.token}`, "content-type": "application/json" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      },
    );
    await answer.body?.cancel().catch(() => {});
    // 401: the cloud already refuses this token.
    if (answer.status === 204 || answer.status === 401) return undefined;
    return `the cloud answered ${answer.status}`;
  } catch {
    return "the cloud could not be reached";
  }
}

/** Erases the keys of services, and what waits for the person. */
async function eraseKeys(paths: NodePaths): Promise<void> {
  if (!existsSync(paths.home)) return;
  // Alone, or one that notes a use of a key would write it back.
  const erase = async () => {
    await rm(paths.services, { force: true });
    await sweepParts(paths.services);
  };
  // A lock that cannot be had keeps no key here.
  await alone(paths.services, erase).catch(erase);
  // Its folder stays: the app looks at it.
  for (const name of await readdir(paths.actions).catch(() => [] as string[]))
    await rm(join(paths.actions, name), { recursive: true, force: true });
}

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
  // First, and with no pairing too: cut short later, it would leave them here.
  // What cannot be erased does not keep the token: it is tried again, and told, at the end.
  await eraseKeys(paths).catch(() => {});
  let found: Credentials | undefined;
  let unreadable = false;
  try {
    found = await loadCredentials(paths);
  } catch {
    // Not one this node would use: there is no token to send, and it goes too.
    unreadable = true;
  }
  if (!found && !unreadable) {
    await eraseKeys(paths);
    return undefined;
  }
  const result: Unpaired = {
    ...(found ? { nodeId: found.nodeId } : {}),
    revoked: false,
    ...(unreadable ? { reason: "the credentials file could not be read" } : {}),
  };
  if (found) {
    const reason = await revokeToken(found, options);
    result.revoked = reason === undefined;
    if (reason) result.reason = reason;
  }
  await rm(paths.credentials, { force: true });
  await rm(paths.privateKey, { force: true });
  await rm(paths.approvals, { force: true });
  await rm(paths.approvalKeys, { force: true });
  // One typed meanwhile, while the cloud was asked.
  await eraseKeys(paths).catch((error: Error) => {
    const token = result.reason ? ` The token may still be taken: ${result.reason}.` : "";
    throw new Error(`The keys of services could not be erased: ${error.message}.${token}`);
  });
  return result;
}
