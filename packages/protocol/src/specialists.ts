import { z } from "zod";
import { approvalKeyId, argsDigest } from "./approvals.ts";
import {
  absolutePath,
  entityId,
  instant,
  label,
  message,
  permissionLevel,
  typedText,
} from "./envelope.ts";
import { agentScope, errorInfo } from "./messages.ts";

/**
 * Since 1.2, for a node that announces `specialists` (ADR-0012): ready-made
 * agents devpit signs. The cloud carries the packages and the operator's clicks;
 * the node checks devpit's signature with a key of its own build.
 */

export const specialistId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
export const specialistVersion = z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/);
const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const listNumber = z.number().int().min(0).max(1_000_000_000);

/** The platforms a tool is installed on, as the node names its own. */
export const specialistPlatform = z.enum([
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
]);

/** What a package has installed: a tool the node knows, by the exact archive. Never an address. */
export const specialistTool = z
  .object({
    tool: z.enum(["devflow"]),
    version: specialistVersion,
    archives: z.partialRecord(
      specialistPlatform,
      z
        .object({
          sha256: argsDigest,
          bytes: z
            .number()
            .int()
            .min(1)
            .max(64 * 1024 * 1024),
        })
        .strict(),
    ),
  })
  .strict();

/** A package: data only. What the node does not know in it is refused, so what is checked is all that was signed. */
export const specialistPackage = z
  .object({
    kind: z.literal("specialist.package"),
    format: z.literal(1),
    id: specialistId,
    version: specialistVersion,
    name: label(64).pipe(z.string().min(1)),
    about: label(300),
    instructions: typedText(32_000),
    /** What it does, by a name the node knows. */
    job: z.enum(["devflow.attack"]),
    /** What its reader may use. */
    tools: z.array(z.enum(["read"])).max(4),
    install: z.array(specialistTool).max(4),
    limits: z
      .object({
        level: permissionLevel,
        seconds: z
          .number()
          .int()
          .min(60)
          .max(4 * 3600),
      })
      .strict(),
    /** The number of the newest withdrawal list when it was signed: the node must hold that one or a later. */
    withdrawals: listNumber,
    issuedAt: instant,
  })
  .strict();

/** The versions devpit took back. Each list replaces the one before. */
export const specialistWithdrawals = z
  .object({
    kind: z.literal("specialist.withdrawals"),
    number: listNumber,
    versions: z.array(z.object({ id: specialistId, version: specialistVersion }).strict()).max(500),
    issuedAt: instant,
  })
  .strict();

/** Signed over `canonicalJson` of what it carries, with devpit's key for Specialists. */
export const signedSpecialistPackage = z
  .object({ package: specialistPackage, keyId: approvalKeyId, signature })
  .strict();
export const signedSpecialistWithdrawals = z
  .object({ withdrawals: specialistWithdrawals, keyId: approvalKeyId, signature })
  .strict();

/** Files and folders of a repository, from its top. */
export const surfacePath = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^/\-\\\0][^\\\0]*$/)
  .refine((p) => p.split("/").every((part) => part !== ".."), { message: "climbs out" })
  .refine((p) => label(1024).safeParse(p).success, { message: "control character" });

/** The longest a click for a Specialist lives. */
export const SPECIALIST_GRANT_MS = 5 * 60_000;

const click = {
  id: entityId,
  nodeId: entityId,
  specialist: specialistId,
  version: specialistVersion,
  /** The operator's own click on the screen: never text, never the Assistant's. */
  basis: z.object({ kind: z.literal("click"), ref: entityId, by: entityId }).strict(),
  issuedAt: instant,
  expiresAt: instant,
};
/** The operator's click for one thing on one computer, used once. */
export const specialistGrant = z
  .discriminatedUnion("kind", [
    /** Installs this package, by the SHA-256 of its `canonicalJson`, and what it names. */
    z.object({ ...click, kind: z.literal("specialist.install"), digest: argsDigest }).strict(),
    /** One run, over these paths of this folder. */
    z
      .object({
        ...click,
        kind: z.literal("specialist.run"),
        runId: entityId,
        agentId: entityId,
        folder: absolutePath,
        paths: z.array(surfacePath).min(1).max(20),
        /** The findings may go to the cloud; without it only how many there were. */
        share: z.boolean(),
      })
      .strict(),
  ])
  .refine(
    (g) => {
      const span = Date.parse(g.expiresAt) - Date.parse(g.issuedAt);
      return span > 0 && span <= SPECIALIST_GRANT_MS;
    },
    { message: "valid for at most five minutes" },
  );
/** Signed over `canonicalJson(grant)` with the key approvals are signed with (`welcome.approvalKeys`). */
export const signedSpecialistGrant = z
  .object({ grant: specialistGrant, keyId: approvalKeyId, signature })
  .strict();

/** Cloud → node: install a version. The node answers `specialist.installed` with the same `requestId`. */
export const specialistInstall = message("specialist.install", {
  requestId: entityId,
  package: signedSpecialistPackage,
  withdrawals: signedSpecialistWithdrawals,
  approval: signedSpecialistGrant,
});

/** Cloud → node: the newest withdrawal list, on connect and when it changes. An older one changes nothing. */
export const specialistWithdraw = message("specialist.withdraw", {
  withdrawals: signedSpecialistWithdrawals,
});

export type SpecialistPackage = z.infer<typeof specialistPackage>;
export type SpecialistWithdrawals = z.infer<typeof specialistWithdrawals>;
export type SignedSpecialistPackage = z.infer<typeof signedSpecialistPackage>;
export type SignedSpecialistWithdrawals = z.infer<typeof signedSpecialistWithdrawals>;
export type SpecialistGrant = z.infer<typeof specialistGrant>;
export type SignedSpecialistGrant = z.infer<typeof signedSpecialistGrant>;
export type SpecialistInstall = z.infer<typeof specialistInstall>;
export type SpecialistPlatform = z.infer<typeof specialistPlatform>;
export type SpecialistRunGrant = Extract<SpecialistGrant, { kind: "specialist.run" }>;

/** Who a run is for, beside what the operator clicked: the scope comes from the agent's settings. */
export const specialistScope = agentScope;
export const specialistError = errorInfo;
