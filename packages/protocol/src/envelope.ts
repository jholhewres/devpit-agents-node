import { z } from "zod";

/** Major version: the `v` of every message. A change that breaks either side bumps it. */
export const PROTOCOL_MAJOR = 1 as const;
/** Minor version: additions both sides can ignore. */
export const PROTOCOL_MINOR = 2;
export const PROTOCOL_VERSION = `${PROTOCOL_MAJOR}.${PROTOCOL_MINOR}`;

/** Largest WebSocket message either side accepts, in bytes. */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/** Ids of messages, nodes, accounts, agents, tasks and sessions: safe in paths and tmux names. */
export const entityId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** A moment in UTC, as an ISO 8601 text. */
export const instant = z.iso.datetime();
/** A model or CLI session id passed to the CLI as one argument: never starts like a flag. */
export const cliToken = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/);
/** A model by its name or, since 1.2 and for a CLI of many providers, as `PROVIDER/MODEL`. */
export const modelName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/);
/** The profile a node's CLI runs with unless told another: no profile is named so. */
export const DEFAULT_PROFILE = "default";
/** Since 1.2: the name the operator gave a CLI profile on the node. */
export const cliProfileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
/**
 * Since 1.2, to a node that announces `cli_profiles`: the profiles something may
 * run with, the preferred first. The node takes the first that is there and
 * logged in, and no other; without them, its own default.
 */
export const cliProfiles = z.array(cliProfileName).min(1).max(8);
export const protocolVersion = z.string().regex(/^\d{1,3}\.\d{1,3}$/);

/**
 * Since 1.2: how far a session may act without asking, lowest first. The node
 * maps each to the CLI's own permission mode and refuses one above its ceiling. `read-only` is no level of its own any more: a
 * node takes it as `ask`, and the cloud is not to send it.
 */
export const permissionLevel = z.enum(["read-only", "ask", "default", "auto", "full"]);
export type PermissionLevel = z.infer<typeof permissionLevel>;

/**
 * Since 1.2: how far the operator lets the Assistant approve permission prompts
 * for them on a node: nothing, plain reads in the session's folder, or also
 * what they say yes to in the chat.
 */
export const assistantLevel = z.enum(["deny", "reads", "chat"]);
export type AssistantLevel = z.infer<typeof assistantLevel>;

/** Since 1.2: how hard the CLI thinks, as the CLI names it. */
export const effortLevel = z.enum(["low", "medium", "high", "xhigh", "max"]);

/**
 * Control, format (bidi, zero-width, BOM, tags) and line/paragraph separator
 * characters: never in a one-line label. ZWNJ and ZWJ stay allowed: Persian,
 * Indic scripts and emoji sequences need them.
 */
const UNSAFE = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** One line of peer-written text that may be shown or printed: no unsafe character. */
export function label(max: number) {
  return z
    .string()
    .max(max)
    .refine((s) => !UNSAFE.test(s), { message: "control, format or separator character" });
}

/** Characters that act in a terminal: every control character except newline and tab. */
const TERMINAL_UNSAFE = /[^\P{Cc}\n\t]/u;

/**
 * Text that is typed into a session's terminal (a brief, a message): newlines
 * and tabs, never CR, ESC or other control characters that would submit, end
 * a bracketed paste or drive the terminal.
 */
export function typedText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !TERMINAL_UNSAFE.test(s), { message: "control character" });
}

/**
 * An absolute path with no empty, `.` or `..` segment and no NUL. A Windows one
 * travels in one form only, `C:/Users/ana/work`: its names hold no `\`, no
 * stream (`a:b`) and no end in a dot or a space, which Windows drops.
 */
export const absolutePath = z
  .string()
  .max(4096)
  // One expression, so that the tools' JSON schema tells it too.
  .regex(/^(?:(?:\/[^/\0]+)+|[A-Z]:(?:\/[^/\\:*?"<>|\0]*[^/\\:*?"<>|\0. ])+)$/)
  .refine((p) => p.split("/").every((part) => part !== "." && part !== ".."), {
    message: "dot segment",
  })
  // A folder is shown on the web and typed into briefs: no escape, CR or bidi control.
  .refine((p) => !UNSAFE.test(p), { message: "control, format or separator character" });

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** An http(s) URL of at most 2048 characters with no unsafe characters; plain http only for a loopback host. */
export const webUrl = z
  .url({ protocol: /^https?$/, abort: true })
  .max(2048)
  .refine((s) => !UNSAFE.test(s), { message: "control, format or separator character" })
  .refine(
    (s) => {
      // Never throws: an unparseable string already failed above, and is refused here too.
      const url = URL.parse(s);
      return url !== null && (url.protocol === "https:" || LOOPBACK.has(url.hostname));
    },
    { message: "plain http only for a loopback host" },
  )
  .refine(
    (s) => {
      const url = URL.parse(s);
      return url !== null && url.username === "" && url.password === "";
    },
    { message: "no user or password in the URL" },
  );

/** How deep a peer-written JSON value may nest. */
export const MAX_JSON_DEPTH = 64;

function depthWithin(value: unknown, max: number): boolean {
  const stack: Array<[unknown, number]> = [[value, 0]];
  while (stack.length) {
    const [v, d] = stack.pop() as [unknown, number];
    if (v === null || typeof v !== "object") continue;
    if (d >= max) return false;
    for (const child of Object.values(v)) stack.push([child, d + 1]);
  }
  return true;
}

/** Any JSON value written by a peer (tool input and arguments), nested at most MAX_JSON_DEPTH levels. */
export const jsonValue = z
  .unknown()
  .refine((v) => depthWithin(v, MAX_JSON_DEPTH), { message: "nested too deep" });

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

/**
 * Turns Zod issues into paths and codes only, so no received value (a token,
 * a secret) leaks. A path segment that is not a plain key or an index (a
 * peer-written record key) is shown as `*`.
 */
export function issuesOf(error: z.ZodError): ParseIssue[] {
  const safe = (part: PropertyKey) =>
    typeof part === "number" || /^[A-Za-z0-9_]{1,64}$/.test(String(part)) ? String(part) : "*";
  return error.issues
    .slice(0, 20)
    .flatMap((issue): ParseIssue[] => {
      const path = issue.path.map(safe);
      // An unexpected key is named (when it is a plain name), so a refusal says what was refused.
      if (issue.code === "unrecognized_keys") {
        return issue.keys
          .slice(0, 8)
          .map((key) => ({ path: [...path, safe(key)].join("."), code: issue.code }));
      }
      return [{ path: path.join("."), code: issue.code }];
    })
    .slice(0, 20);
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: ParseIssue[] };

/** Validates untrusted data against a schema without throwing. */
export function parseWith<S extends z.ZodType>(schema: S, data: unknown): ParseResult<z.output<S>> {
  const result = schema.safeParse(data);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, issues: issuesOf(result.error) };
}

/** A CLI's own MCP server as that CLI names it, which is freer than a profile's may be. */
export const cliServerName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}]+$/u)
  .refine((name) => name === name.trim(), { message: "a name neither begins nor ends in spaces" });
