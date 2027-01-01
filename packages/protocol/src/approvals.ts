import { z } from "zod";
import {
  cliServerName,
  cliToken,
  entityId,
  instant,
  jsonValue,
  label,
  message,
} from "./envelope.ts";
import { serviceHost } from "./services.ts";

/**
 * Since 1.2: approvals the cloud signs from the operator's click (ADR-0003).
 * They let through a call that writes to an outside service: of a `connection`
 * (Gmail, GitHub...), or of a server the CLI has of its own (`cli`).
 */

/** An outside service, by its slug (`gmail`), and one of its tools (`GMAIL_SEND_EMAIL`). */
export const connectionSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const connectionTool = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** The SHA-256, in hex, of `canonicalJson` of a call's arguments (`{}` when it has none). */
export const argsDigest = z.string().regex(/^[0-9a-f]{64}$/);

/** The largest arguments a call may ask approval for, as JSON in UTF-8. */
export const APPROVAL_ARGS_MAX_BYTES = 256 * 1024;
/** The longest an approval lives. */
export const APPROVAL_MAX_MS = 60 * 60 * 1000;

/**
 * JSON with every object's keys sorted (by UTF-16 code unit), no spaces, and
 * undefined members left out: the bytes both sides hash, sign and verify.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * An approval for one agent on one node, signed over `canonicalJson(grant)`.
 * With `argsDigest` it covers that exact call, without it any call of the tool.
 * Unknown keys are refused, so what is checked is exactly what was signed.
 */
const granted = z
  .object({
    id: entityId,
    nodeId: entityId,
    agentId: entityId,
    taskId: entityId.optional(),
    tool: connectionTool,
    /** A click of the operator's, on the card or when they pre-approved the tool: never text. */
    basis: z.object({ kind: z.literal("click"), ref: entityId, by: entityId }).strict(),
    issuedAt: instant,
    expiresAt: instant,
  })
  .strict();
export const approvalGrant = z
  .discriminatedUnion("kind", [
    granted.extend({
      kind: z.literal("connection"),
      connection: connectionSlug,
      /** One given to a session is that session's alone. */
      sessionId: entityId.optional(),
      /** The connections server the call goes to; without it, `composio`. */
      server: z.string().min(1).max(64).optional(),
      argsDigest: argsDigest.optional(),
      uses: z.number().int().min(1).max(5),
    }),
    /** One call of a server the CLI has of its own, under the one profile it was asked with. */
    granted.extend({
      kind: z.literal("cli"),
      server: cliServerName,
      cliProfile: cliToken.optional(),
      argsDigest,
      uses: z.literal(1),
    }),
    /** One request of writes to a service, with the very key the person typed for it. */
    granted.extend({
      kind: z.literal("service"),
      taskId: entityId,
      host: serviceHost,
      keyId: entityId,
      argsDigest,
      uses: z.literal(1),
    }),
  ])
  .refine(
    (g) => {
      const span = Date.parse(g.expiresAt) - Date.parse(g.issuedAt);
      return span > 0 && span <= APPROVAL_MAX_MS;
    },
    { message: "valid for at most an hour" },
  );

/** An Ed25519 key's id, its raw public key and a signature, both in base64url. */
export const approvalKeyId = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
export const approvalKey = z.object({
  id: approvalKeyId,
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/**
 * Cloud → node: a signed approval, at once when the operator pre-approved the
 * tool, or after their click. Every one still good and not spent is sent again
 * after `welcome`.
 */
export const approvalGrantMessage = message("approval.grant", {
  /** The `approval.request` this answers, when it answers one. */
  requestId: entityId.optional(),
  grant: approvalGrant,
  keyId: approvalKeyId,
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});

/**
 * Cloud → node: no approval yet. `asked`: the operator has the card in front of
 * them; `refused`: there is nothing to ask, for the reason in `message`.
 */
export const approvalAnswer = message("approval.answer", {
  requestId: entityId,
  status: z.enum(["asked", "refused"]),
  /** Given to the agent as it is. */
  message: label(1000).optional(),
});

/**
 * Node → cloud: a call that needs an approval. The same `requestId` sent again
 * gets the same answer. The cloud computes the digest from `args` itself and
 * shows the operator what they hold, so the card cannot differ from what is approved.
 */
export const approvalRequest = message("approval.request", {
  requestId: entityId,
  agentId: entityId,
  turnId: entityId.optional(),
  sessionId: entityId.optional(),
  taskId: entityId.optional(),
  action: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("connection"),
      /** The connections server the call went to (`composio`). */
      server: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
      tool: connectionTool,
      argsDigest,
    }),
    /** Only to a cloud that announces `cli_connectors`, and only of a turn. */
    z.object({
      kind: z.literal("cli"),
      server: cliServerName,
      cliProfile: cliToken.optional(),
      tool: connectionTool,
      argsDigest,
    }),
    /** Only to a cloud that announces `actions.local`; `args` is its host and calls, in order. */
    z.object({
      kind: z.literal("service"),
      host: serviceHost,
      keyId: entityId,
      tool: connectionTool,
      argsDigest,
    }),
  ]),
  args: jsonValue
    .refine((v) => typeof v === "object" && v !== null && !Array.isArray(v), {
      message: "an object",
    })
    .refine(
      (v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= APPROVAL_ARGS_MAX_BYTES,
      { message: "too large" },
    ),
  at: instant,
})
  .refine((m) => (m.turnId === undefined) !== (m.sessionId === undefined), {
    message: "a turn's call or a session's",
  })
  .refine((m) => m.action.kind !== "cli" || m.turnId !== undefined, {
    message: "a call of the CLI's own servers is a turn's",
  });

export type ApprovalGrant = z.infer<typeof approvalGrant>;
export type ApprovalKey = z.infer<typeof approvalKey>;
export type ApprovalGrantMessage = z.infer<typeof approvalGrantMessage>;
export type ApprovalAnswer = z.infer<typeof approvalAnswer>;
export type ApprovalRequest = z.infer<typeof approvalRequest>;
