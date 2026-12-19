import { generateKeyPairSync, type KeyObject, randomUUID, sign } from "node:crypto";
import { digestOf } from "@devpit/node-core";
import {
  type ApprovalKey,
  canonicalJson,
  type SignedSpecialistGrant,
  type SignedSpecialistPackage,
  type SignedSpecialistWithdrawals,
  type SpecialistGrant,
  type SpecialistPackage,
  type SpecialistRunGrant,
} from "@devpit/protocol";

/** A key made for this test run alone. */
export function testKey(id: string): { key: ApprovalKey; secret: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    key: { id, publicKey: publicKey.export({ format: "jwk" }).x as string },
    secret: privateKey,
  };
}
type Signer = ReturnType<typeof testKey>;

const signature = (what: unknown, { secret }: Signer) =>
  sign(null, Buffer.from(canonicalJson(what)), secret).toString("base64url");

export const pentest = (over: Partial<SpecialistPackage> = {}): SpecialistPackage => ({
  kind: "specialist.package",
  format: 1,
  id: "pentest",
  version: "1.0.0",
  name: "Pentest",
  about: "Attacks your code in an isolated environment.",
  instructions: "Look for holes an attacker could use.",
  job: "devflow.attack",
  tools: ["read"],
  install: [],
  runtimes: [],
  limits: { level: "read-only", seconds: 3600 },
  withdrawals: 1,
  issuedAt: "2026-12-19T12:00:00.000Z",
  ...over,
});

export const signedPackage = (by: Signer, pkg = pentest()): SignedSpecialistPackage => ({
  package: pkg,
  keyId: by.key.id,
  signature: signature(pkg, by),
});

export function signedList(
  by: Signer,
  number = 1,
  versions: { id: string; version: string }[] = [],
): SignedSpecialistWithdrawals {
  const withdrawals = {
    kind: "specialist.withdrawals" as const,
    number,
    versions,
    issuedAt: "2026-12-19T12:00:00.000Z",
  };
  return { withdrawals, keyId: by.key.id, signature: signature(withdrawals, by) };
}

const click = (at = Date.now()) => ({
  id: randomUUID(),
  nodeId: "n1",
  basis: { kind: "click" as const, ref: "click1", by: "u1" },
  issuedAt: new Date(at).toISOString(),
  expiresAt: new Date(at + 60_000).toISOString(),
});

export const signedGrant = (by: Signer, grant: SpecialistGrant): SignedSpecialistGrant => ({
  grant,
  keyId: by.key.id,
  signature: signature(grant, by),
});

export const installGrant = (by: Signer, pkg: SpecialistPackage, over: object = {}) =>
  signedGrant(by, {
    ...click(),
    kind: "specialist.install",
    specialist: pkg.id,
    version: pkg.version,
    digest: digestOf(pkg),
    runtimes: [],
    ...over,
  } as SpecialistGrant);

export const runGrant = (by: Signer, folder: string, over: Partial<SpecialistRunGrant> = {}) =>
  signedGrant(by, {
    ...click(),
    kind: "specialist.run",
    specialist: "pentest",
    version: "1.0.0",
    runId: "run1",
    agentId: "a1",
    folder,
    paths: ["src"],
    share: false,
    ...over,
  });

export const installOrder = (
  publisher: Signer,
  cloud: Signer,
  pkg = pentest(),
  list = signedList(publisher),
) => ({
  v: 1 as const,
  type: "specialist.install" as const,
  requestId: randomUUID(),
  package: signedPackage(publisher, pkg),
  withdrawals: list,
  approval: installGrant(cloud, pkg),
});
