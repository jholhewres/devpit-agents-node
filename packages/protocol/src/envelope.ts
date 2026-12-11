import { z } from "zod";

/** Major version: the `v` of every message. A change that breaks either side bumps it. */
export const PROTOCOL_MAJOR = 1 as const;
/** Minor version: additions both sides can ignore. */
export const PROTOCOL_MINOR = 0;
export const PROTOCOL_VERSION = `${PROTOCOL_MAJOR}.${PROTOCOL_MINOR}`;

/** Largest WebSocket message either side accepts, in bytes. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Ids of messages, nodes, accounts, agents, tasks and sessions: safe in paths and tmux names. */
export const entityId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const protocolVersion = z.string().regex(/^\d{1,3}\.\d{1,3}$/);

const envelopeShape = {
  v: z.literal(PROTOCOL_MAJOR),
  id: messageId.optional(),
  re: messageId.optional(),
};

/** A wire message: the envelope `{ v, type, id?, re? }` plus its payload. */
export function message<const T extends string, S extends z.ZodRawShape>(type: T, shape: S) {
  return z.object({ ...envelopeShape, type: z.literal(type), ...shape });
}

export type ParseIssue = { path: string; code: string };

/** Turns Zod issues into paths and codes only, so no received value (a token, a secret) leaks. */
export function issuesOf(error: z.ZodError): ParseIssue[] {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path.map(String).join("."),
    code: issue.code,
  }));
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: ParseIssue[] };

/** Validates untrusted data against a schema without throwing. */
export function parseWith<S extends z.ZodType>(schema: S, data: unknown): ParseResult<z.output<S>> {
  const result = schema.safeParse(data);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: issuesOf(result.error) };
}
