import { z } from "zod";
import { jsonValue } from "./envelope.ts";

/** A host of the web in its plain form: no port, user, path, final dot or IP. */
export const serviceHost = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/)
  .refine((host) => URL.parse(`https://${host}/`)?.hostname === host, { message: "not a host" });

/** An absolute path that a URL parser leaves as it is: what is asked is what is sent. */
export const servicePath = z
  .string()
  .max(2048)
  .regex(/^\/(?!\/)[\x21-\x7e]*$/)
  .refine((path) => !/[\\#?]|%2f|%5c|%2e|%0|%1|%7f/i.test(path), { message: "unsafe character" })
  .refine((path) => URL.parse(`https://a.example${path}`)?.pathname === path, {
    message: "not as it would be sent",
  });

const OVERRIDES = /^_*(?:x[-_]?)?(?:http[-_]?)?method(?:[-_]?override)?_*$/i;
const VERB = /^\s*(?:get|head|post|put|patch|delete|options|merge|move|copy|purge)\s*$/i;
/**
 * Whether a name in a query or a body has a service take the call for one of another method.
 * `method` alone is a name of many things (JSON-RPC's too), unless its value is one of HTTP's.
 */
export function overridesMethod(name: string, value?: unknown): boolean {
  // As PHP reads a name: `.method` and `_method[]` are `_method`.
  const plain = name.trim().replace(/[.\s[\]]/g, "_");
  if (/^method$/i.test(plain)) return typeof value === "string" && VERB.test(value);
  return OVERRIDES.test(plain);
}

const queryValue = z.string().max(4096);
/** One call of a service, as the agent asks for it: no header and no host of its own. */
export const serviceCall = z.object({
  method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]),
  path: servicePath,
  query: z
    .record(z.string().min(1).max(256), queryValue)
    .refine(
      (query) => !Object.entries(query).some(([name, value]) => overridesMethod(name, value)),
      {
        message: "overrides the method",
      },
    )
    .optional(),
  /** A JSON value, or a text sent as it is. */
  body: jsonValue.optional(),
});
export type ServiceCallAsked = z.infer<typeof serviceCall>;

/** The most writes one approval lets through. */
export const MAX_SERVICE_CALLS = 10;
/** The most characters, as JSON, calls that need a click may have: the card shows them whole. */
export const MAX_SERVICE_SHOWN = 6000;

/** What a header must not be for a key to go in it: it steers the request or ends in logs. */
const NOT_FOR_KEYS =
  /^(?:host|cookie|origin|referer|user-agent|forwarded|from|via|date|te|trailer|upgrade|connection|keep-alive|transfer-encoding|expect|range|if-.*|content-.*|accept.*|cache-control|pragma|proxy-.*|sec-.*|x-forwarded.*|x-real-ip|.*client-ip|cf-.*|x-http-method.*|x-method.*|set-cookie.*|http2-settings|x-original-.*|x-rewrite-.*)$/i;
/** The header a service takes its key in. */
export const serviceHeader = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
  .refine((name) => !NOT_FOR_KEYS.test(name), { message: "not a header for a key" });
