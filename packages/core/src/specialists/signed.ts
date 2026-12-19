import type {
  ApprovalKey,
  SignedSpecialistPackage,
  SignedSpecialistWithdrawals,
  SpecialistPackage,
  SpecialistWithdrawals,
} from "@devpit/protocol";
import { signedSpecialistPackage, signedSpecialistWithdrawals } from "@devpit/protocol";
import { signedBy } from "../approvals.ts";

/**
 * devpit's keys for Specialists, and for nothing else (ADR-0012): the one in
 * use and, when there is one, a spare. Built in: nothing the cloud or a file
 * says changes them.
 */
export const SPECIALIST_KEYS: readonly ApprovalKey[] = [
  { id: "specialists-1", publicKey: "yQa3ZwM59xkWFPVzXCrkBw6QBfuxrqLq-lcGLGBieCA" },
];

/** Why the node does not take or run a Specialist; the message is shown to the operator. */
export class SpecialistRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function checked(
  keys: readonly ApprovalKey[],
  what: SpecialistPackage | SpecialistWithdrawals,
  keyId: string,
  signature: string,
): void {
  const key = keys.find((k) => k.id === keyId);
  if (!key)
    throw new SpecialistRefused(
      "specialist_unknown_key",
      "It is signed with a key this node does not know. A newer devpit-node may know it.",
    );
  if (!signedBy(key.publicKey, what, signature))
    throw new SpecialistRefused(
      "specialist_bad_signature",
      "Its signature does not match: it was changed after devpit signed it, or devpit did not sign it.",
    );
}

/** The package `data` holds, once its shape and its signature are right. */
export function readPackage(keys: readonly ApprovalKey[], data: unknown): SignedSpecialistPackage {
  const parsed = signedSpecialistPackage.safeParse(data);
  if (!parsed.success)
    throw new SpecialistRefused(
      "specialist_invalid",
      "It is not a signed Specialist this node can read. A newer devpit-node may.",
    );
  checked(keys, parsed.data.package, parsed.data.keyId, parsed.data.signature);
  return parsed.data;
}

/** The withdrawal list `data` holds, once its shape and its signature are right. */
export function readWithdrawals(
  keys: readonly ApprovalKey[],
  data: unknown,
): SignedSpecialistWithdrawals {
  const parsed = signedSpecialistWithdrawals.safeParse(data);
  if (!parsed.success)
    throw new SpecialistRefused("specialist_invalid", "The list of withdrawn versions is not one.");
  checked(keys, parsed.data.withdrawals, parsed.data.keyId, parsed.data.signature);
  return parsed.data;
}
