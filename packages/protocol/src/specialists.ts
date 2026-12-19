import { z } from "zod";
import { approvalKeyId, argsDigest } from "./approvals.ts";
import {
  absolutePath,
  cliProfiles,
  cliToken,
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

/** Announced by both sides; a cloud that does not is sent none of these messages. */
export const SPECIALISTS = "specialists";
/** Announced by a node that can run again the attacks an earlier run confirmed; none does yet. */
export const SPECIALISTS_REPEAT = "specialists.repeat";

export const specialistId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
/** One spelling only, as a withdrawal names it by its text: no leading zeros. */
export const specialistVersion = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/);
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

/** What a project's tests run in, by its name and version: `node-22`, `python-3.12`, `go-1.25`. */
export const runtimeId = z.string().regex(/^(?:node|python|go)-\d{1,3}(?:\.\d{1,3})?$/);

/** A container image of Docker's official ones, by the exact content; `bytes` is what is downloaded. */
export const specialistRuntime = z
  .object({
    id: runtimeId,
    image: z.string().regex(/^(?:node|python|golang)@sha256:[0-9a-f]{64}$/),
    bytes: z.partialRecord(z.enum(["x64", "arm64"]), z.number().int().min(1)),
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
    /** Each one is downloaded only when the operator installs it. */
    runtimes: z.array(specialistRuntime).max(16),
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
    z
      .object({
        ...click,
        kind: z.literal("specialist.install"),
        digest: argsDigest,
        /** The runtimes to download with it, whose size the operator saw. */
        runtimes: z.array(runtimeId).max(16),
      })
      .strict(),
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
        /** The run whose confirmed attacks run again; only to a node that announces `specialists.repeat`. */
        repeat: entityId.optional(),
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

/** Cloud → node: what would keep a Specialist from running on a folder. Nothing is run or kept. */
export const specialistCheck = message("specialist.check", {
  requestId: entityId,
  specialist: specialistId,
  version: specialistVersion,
  folder: absolutePath,
  /** Said even when it is free: without it the order is refused. */
  scope: agentScope,
});

/**
 * Cloud → node: one run. Sent again with the same `runId` it is the same work:
 * the node goes on with it, or sends its `specialist.done` again.
 */
export const specialistStart = message("specialist.start", {
  runId: entityId,
  approval: signedSpecialistGrant,
  /** Said even when it is free: without it the order is refused. */
  scope: agentScope,
  /** The model that reads; the Specialist's own choice without it. */
  model: cliToken.optional(),
  cliProfiles: cliProfiles.optional(),
});

/** Cloud → node: the run is no longer wanted; all it started on the computer ends. */
export const specialistCancel = message("specialist.cancel", { runId: entityId });

const line = (max: number) => label(max);

/** Something a Specialist needs that is not there, and what the operator does about it. */
export const specialistMissing = z.object({
  /**
   * `sandbox`, `runtime`, `tool`, `cli`, `cli_login`, `git`, `repository`,
   * `language`, `platform`; others may come.
   */
  code: z.string().regex(/^[a-z_]{1,64}$/),
  message: line(500),
});

/** Node → cloud: what is installed and what isolates it here, on connect and on every change. */
export const specialistState = message("specialist.state", {
  specialists: z.array(z.object({ id: specialistId, version: specialistVersion })).max(64),
  /** None when this computer has no isolated environment: nothing then runs. */
  sandbox: z.enum(["docker"]).nullable(),
  /** Why there is none, and what to do about it. */
  missing: specialistMissing.optional(),
});

/** Node → cloud: how an install ended. */
export const specialistInstalled = message("specialist.installed", {
  requestId: entityId,
  specialist: specialistId,
  version: specialistVersion,
  status: z.enum(["ok", "error"]),
  error: errorInfo.optional(),
});

/** The most parts a check names, and the longest path one has. */
export const SPECIALIST_PARTS = { most: 200, path: 200 } as const;

/** A folder of the project's last commit an attack may be asked on. Its path is data. */
export const specialistPart = z.object({
  path: surfacePath.refine((p) => p.length <= SPECIALIST_PARTS.path, { message: "too long" }),
  /** The files a run on it reads, those in its folders too. */
  files: z.number().int().min(1),
});

/** Node → cloud: the answer to `specialist.check`; ready when nothing is missing. */
export const specialistChecked = message("specialist.checked", {
  requestId: entityId,
  missing: z.array(specialistMissing).max(16),
  /** The runtime this project needs, also when it is missing. */
  runtime: runtimeId.optional(),
  /** Largest first, none inside another; absent when the last commit was not read. */
  parts: z.array(specialistPart).max(SPECIALIST_PARTS.most).optional(),
  /** Files of the commit in none of `parts`; dependencies and generated ones are not counted. */
  partsLeft: z.number().int().min(0).optional(),
});

/** Node → cloud: where a run is. */
export const specialistProgress = message("specialist.progress", {
  runId: entityId,
  stage: z.enum(["waiting", "preparing", "proving_sandbox", "attacking"]),
});

export const specialistRef = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** One hole looked into. No code and no text of the project's: those stay on the computer. */
export const specialistFinding = z.object({
  /** Names it within its run only: another run's same one may be another hole. */
  ref: specialistRef.optional(),
  title: line(300),
  severity: z.enum(["critical", "high", "medium", "low"]),
  /** `not_tested` is no good news: nothing was shown either way. */
  status: z.enum(["confirmed", "refuted", "not_tested"]),
  class: line(64).optional(),
  file: line(1024).optional(),
  line: z.number().int().min(0).optional(),
});

/** Node → cloud: how a run ended. The whole report stays on the computer. */
export const specialistDone = message("specialist.done", {
  runId: entityId,
  status: z.enum(["ok", "error", "cancelled"]),
  error: errorInfo.optional(),
  /** With `ok`. */
  counts: z
    .object({
      confirmed: z.number().int().min(0),
      refuted: z.number().int().min(0),
      notTested: z.number().int().min(0),
    })
    .optional(),
  /** Only when the operator's click for this run said `share`. Text in it is data. */
  findings: z.array(specialistFinding).max(100).optional(),
  /** The commit that was attacked: changes not committed are not in it. */
  commit: z
    .string()
    .regex(/^[0-9a-f]{40,64}$/)
    .optional(),
  /** With `ok`: the folder on the computer that has the whole report, shared or not. */
  report: absolutePath.optional(),
  durationMs: z.number().int().min(0),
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

export type SpecialistStart = z.infer<typeof specialistStart>;
export type SpecialistDone = z.infer<typeof specialistDone>;
export type SpecialistMissing = z.infer<typeof specialistMissing>;
export type SpecialistPart = z.infer<typeof specialistPart>;
export type SpecialistFinding = z.infer<typeof specialistFinding>;
export type SpecialistRuntime = z.infer<typeof specialistRuntime>;
