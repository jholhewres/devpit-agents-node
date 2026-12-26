import { num, obj, str } from "../cli-output.ts";

/** What went wrong, by the type Codex gives it, in the node's own words. */
const WORDS: Record<string, string> = {
  unauthorized: "OpenAI did not accept the API key kept on this computer.",
  contextWindowExceeded: "The conversation is too long for this model.",
  sessionBudgetExceeded: "The conversation reached its limit of use.",
  usageLimitExceeded: "The OpenAI account reached its limit of use.",
  apiKeySpendLimitExceeded: "The OpenAI API key reached its spending limit.",
  projectSpendLimitExceeded: "The OpenAI project reached its spending limit.",
  organizationSpendLimitExceeded: "The OpenAI organization reached its spending limit.",
  rateLimitExceeded: "OpenAI received too many requests with this API key.",
  serverOverloaded: "OpenAI is overloaded.",
  internalServerError: "OpenAI had an error of its own.",
  modelNotFound: "This OpenAI account cannot use the model.",
  badRequest: "OpenAI refused the request.",
  cyberPolicy: "OpenAI refused the request by its policy.",
  bioPolicy: "OpenAI refused the request by its policy.",
  misalignmentPolicyViolation: "OpenAI refused the request by its policy.",
  httpConnectionFailed: "Codex could not reach OpenAI.",
  responseStreamConnectionFailed: "Codex could not reach OpenAI.",
  responseStreamDisconnected: "The connection to OpenAI was lost.",
  responseTooManyFailedAttempts: "OpenAI did not answer after several tries.",
};

export type Problem = { type: string; message: string; status?: number };

/** What may be told of an error: a type that is known, and never what the provider wrote. */
export function problemOf(error: Record<string, unknown> | undefined): Problem {
  const info = error?.codexErrorInfo;
  const [name, more] =
    typeof info === "string" ? [info] : (Object.entries(obj(info) ?? {})[0] ?? []);
  const said = num(obj(more)?.httpStatusCode);
  const wrote = (str(error?.message) ?? "").startsWith("unexpected status 401") ? 401 : said;
  const type = wrote === 401 ? "unauthorized" : name && Object.hasOwn(WORDS, name) ? name : "other";
  const status = wrote !== undefined && wrote >= 100 && wrote <= 599 ? wrote : undefined;
  // A connection that has a status was answered.
  const words =
    status && /ConnectionFailed$/.test(type) ? "OpenAI answered with an error." : WORDS[type];
  return {
    type,
    message: `${words ?? "Codex ended the turn with an error."} (${type}${status ? `, HTTP ${status}` : ""})`,
    ...(status ? { status } : {}),
  };
}

/** What the log keeps of a provider's words: nothing from a quiet launch, and never the key. */
export function loggedOf(wrote: string, key: string | undefined, quiet = false) {
  return quiet ? {} : { wrote: withoutKey(wrote.slice(0, 8000), key).slice(0, 1000) };
}

/** So short a run of characters is in any text. */
const PIECE = 4;

/**
 * `text` without the key or any piece of it: a provider that refuses a key repeats
 * its ends. Anything else that looks like a key of OpenAI's goes too.
 */
export function withoutKey(text: string, key: string | undefined): string {
  const secret = key?.trim() ?? "";
  const hidden = new Array<boolean>(text.length).fill(false);
  for (const { index, 0: found } of text.matchAll(/sk-[^\s"'<>,;)]*/gi))
    hidden.fill(true, index, index + found.length);
  const size = Math.min(PIECE, secret.length);
  const pieces = new Set<string>();
  for (let i = 0; size && i + size <= secret.length; i++) pieces.add(secret.slice(i, i + size));
  for (let i = 0; size && i + size <= text.length; i++)
    if (pieces.has(text.slice(i, i + size))) hidden.fill(true, i, i + size);
  let out = "";
  for (let i = 0; i < text.length; i++)
    if (!hidden[i]) out += text[i];
    else if (!hidden[i - 1]) out += "[key]";
  return out;
}
