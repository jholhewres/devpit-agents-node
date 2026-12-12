import { ApprovalKeys, loadCredentials } from "@devpit/node-core";
import type { ApprovalKey } from "@devpit/protocol";
import type { Command } from "../context.ts";
import { sayExposed } from "../exposed.ts";

const USAGE = "Usage: devpit-node approvals [show | trust-key KEY...]";

const names = (keys: ApprovalKey[]) => keys.map((k) => `${k.id} ${k.publicKey}`).join(", ");

/** The key approvals must be signed with, and the operator's word when it changes (ADR-0003). */
export const approvalsCommand: Command = async (args, ctx) => {
  const [action = "show", ...named] = args;
  const trusts = action === "trust-key" && named.length > 0;
  if (!trusts && (action !== "show" || named.length)) {
    ctx.err(USAGE);
    return 2;
  }
  const store = new ApprovalKeys(ctx.paths.approvalKeys);
  const kept = await store.get();
  const nodeId = (await loadCredentials(ctx.paths, sayExposed(ctx.err)))?.nodeId;
  const keys = kept && kept.nodeId === nodeId ? kept : undefined;
  if (trusts) {
    const trusted = keys && (await store.trust(named));
    if (!trusted) {
      ctx.err(
        "devpit Agents does not name that key now. To see what it names: devpit-node approvals",
      );
      return 1;
    }
    ctx.out(`Trusted from now on: ${names(trusted)}`);
    return 0;
  }
  if (!keys) {
    ctx.out(
      "No approval key yet: the node keeps the first one devpit Agents names when it connects.",
    );
    return 0;
  }
  ctx.out(`Trusted: ${names(keys.keys) || "none"}`);
  const refused = (keys.offered ?? []).filter(
    (k) => !keys.keys.some((t) => t.id === k.id && t.publicKey === k.publicKey),
  );
  if (refused.length) {
    ctx.out(`Refused: ${names(refused)}`);
    ctx.out(
      `devpit Agents now names another key, so its approvals are refused here. If you know that it changed, run: devpit-node approvals trust-key ${refused.map((k) => k.publicKey).join(" ")}`,
    );
  }
  return 0;
};
