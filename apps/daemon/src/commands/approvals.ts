import { ApprovalKeys, loadCredentials } from "@devpit/node-core";
import type { ApprovalKey } from "@devpit/protocol";
import type { Command } from "../context.ts";

const USAGE = "Usage: devpit-node approvals [show | trust-key]";

const names = (keys: ApprovalKey[]) => keys.map((k) => `${k.id} ${k.publicKey}`).join(", ");

/** The key approvals must be signed with, and the operator's word when it changes (ADR-0003). */
export const approvalsCommand: Command = async (args, ctx) => {
  const [action = "show", ...rest] = args;
  if (rest.length || (action !== "show" && action !== "trust-key")) {
    ctx.err(USAGE);
    return 2;
  }
  const store = new ApprovalKeys(ctx.paths.approvalKeys);
  const kept = await store.get();
  const nodeId = (await loadCredentials(ctx.paths))?.nodeId;
  const keys = kept && kept.nodeId === nodeId ? kept : undefined;
  if (action === "trust-key") {
    if (!keys?.offered) {
      ctx.out("devpit Agents names no key other than the one this node trusts.");
      return 0;
    }
    ctx.out(`Trusted from now on: ${names((await store.trustOffered()) ?? [])}`);
    return 0;
  }
  if (!keys) {
    ctx.out(
      "No approval key yet: the node keeps the first one devpit Agents names when it connects.",
    );
    return 0;
  }
  ctx.out(`Trusted: ${names(keys.keys)}`);
  if (keys.offered) {
    ctx.out(`Refused: ${names(keys.offered)}`);
    ctx.out(
      "devpit Agents now names another key, so its approvals are refused here. If you know that it changed, run: devpit-node approvals trust-key",
    );
  }
  return 0;
};
