import {
  MAX_SERVICE_SHOWN,
  overridesMethod,
  type ServiceCallAsked,
  serviceCall,
  serviceHost,
} from "@devpit/protocol";
import { z } from "zod";
import type { Permit, WantedCall } from "../approvals.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { namesWrite } from "../mcp/connections.ts";
import { markData } from "../mcp/data.ts";
import { errorOutcome, type ProcessIdentity, type ToolOutcome } from "../mcp/server.ts";
import { CallError, callService, type ReachOptions } from "../web/call.ts";
import { hideKey } from "./hide.ts";
import type { ServiceKey, ServiceKeys } from "./store.ts";

const ANSWER_BYTES = 2 * 1024 * 1024;
const ANSWER_CHARS = 60_000;
const asked = z.object({ host: serviceHost, calls: z.array(serviceCall).min(1).max(10) });

/** What reads as an erasure or as several calls in one. */
const ERASES =
  /delete|remove|destroy|purge|erase|wipe|truncate|terminate|revoke|(?<![a-z])(?:drop(?!down|box)|batch|bulk)/i;
/** What was erased is only looked at, in a read: `include_deleted`, `status=terminated`. */
const ERASED =
  /delet(?:ed|ions?)|remov(?:ed|als?)|destroyed|purged|erased|wiped|truncated|terminated|revoked|batches/gi;
/** More words of a write, and those that start a name run together: `/reboot`, `/createuser`. */
const ACTS =
  /(?<![a-z])(?:reboot|shutdown|restart|refund|suspend|(?:send|create|update|insert|publish|cancel|approve|transfer)(?!(?:s|d|r|rs)?(?![a-z]))[a-z]+)/i;
/** Where a text to look for goes, which may say anything but an order to a database. */
const SEARCHED = /^(?:q|query|search|term|terms|text|keywords?|phrase)$/i;
const ORDER =
  /^\s*(?:insert|update|alter|create|drop|replace|merge|grant|exec(?:ute)?|call)\s|[<;]|(?<![a-z])mutation(?![a-z])[\s\S]*\{/i;
const wordy = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");

/** A text as a service may come to read it: its percents and escapes undone, as often as there are. */
function decoded(text: string): string {
  const char = (_: string, percent?: string, code?: string) =>
    String.fromCharCode(Number.parseInt(percent ?? code ?? "", 16));
  let now = text;
  for (let times = 0; times < 5; times++) {
    const next = now.replace(/%([0-7][0-9a-f])|\\u(00[0-7][0-9a-f])/gi, char);
    if (next === now) return now;
    now = next;
  }
  // Nobody writes an honest text so deep: it is taken for what it hides.
  return `${now} delete`;
}
const queryOf = ({ query = {} }: ServiceCallAsked) => Object.entries(query).flat().join(" ");
const erases = (call: ServiceCallAsked): boolean =>
  call.method === "DELETE" ||
  ERASES.test(wordy(decoded(`${call.path} ${queryOf(call)} ${JSON.stringify(call.body ?? "")}`)));

/** Only a GET or HEAD with no word of a write in it is a read. */
export const readsOnly = (call: ServiceCallAsked): boolean => {
  if ((call.method !== "GET" && call.method !== "HEAD") || call.body !== undefined) return false;
  const path = decoded(call.path);
  const query = Object.entries(call.query ?? {}).map((pair) => pair.map(decoded));
  const all = wordy([path, ...query.flat()].join(" ")).replace(ERASED, "");
  if (ERASES.test(all) || ACTS.test(path) || namesWrite(path)) return false;
  return !query.some(([name = "", value = ""]) => {
    // `start=10` is where to begin; `action=start` is what to do.
    if (namesWrite(name, name.toLowerCase() !== "start") || ACTS.test(name)) return true;
    return SEARCHED.test(name) ? ORDER.test(value) : namesWrite(value) || ACTS.test(value);
  });
};

/** Whether a body has the service take the call for one of another method. */
function bodyOverrides(body: unknown): boolean {
  const among = (fields: Iterable<[string, unknown]>) =>
    [...fields].some(([name, value]) => overridesMethod(name, value));
  if (typeof body !== "string")
    return typeof body === "object" && body !== null && among(Object.entries(body));
  if (among(new URLSearchParams(body))) return true;
  try {
    const read = JSON.parse(body);
    return typeof read === "object" && read !== null && among(Object.entries(read));
  } catch {
    return false;
  }
}

/** The header a key goes in, and what goes with it. */
export function headerOf(key: Pick<ServiceKey, "header" | "value">): Record<string, string> {
  return key.header
    ? { [key.header.toLowerCase()]: key.value }
    : { authorization: `Bearer ${key.value}` };
}

export function requestOf(host: string, call: ServiceCallAsked) {
  const url = new URL(`https://${host}${call.path}`);
  for (const [name, value] of Object.entries(call.query ?? {}))
    url.searchParams.append(name, value);
  // The schema refused what a parser changes: this is for one that reads otherwise.
  if (url.hostname !== host || url.pathname !== call.path || url.port || url.username)
    throw new CallError("closed", "That path would lead somewhere else.");
  const text = typeof call.body === "string" ? call.body : JSON.stringify(call.body);
  return {
    url,
    method: call.method,
    headers: {
      accept: "application/json, text/*;q=0.9, */*;q=0.1",
      ...(call.body === undefined
        ? {}
        : {
            "content-type":
              typeof call.body === "string" ? "text/plain; charset=utf-8" : "application/json",
          }),
    },
    ...(call.body === undefined ? {} : { body: text }),
  };
}

export type ServiceCallsOptions = {
  keys: ServiceKeys;
  permit: (call: WantedCall) => Promise<Permit>;
  logger?: Logger;
  reach?: ReachOptions;
};

/**
 * Calls of a service with a key the person typed for an agent. The agent says what to ask and
 * reads what comes back; the key, its header and the host are the node's.
 */
export class ServiceCalls {
  private readonly log: Logger;

  constructor(private readonly options: ServiceCallsOptions) {
    this.log = options.logger ?? silentLogger;
  }

  async answer(raw: unknown, identity: ProcessIdentity): Promise<ToolOutcome> {
    const { agentId, taskId, sessionId, turnId, began, serviceKey } = identity;
    const refuse = (why: string, code = "refused") => {
      this.log.info("service call refused", { code, ...(agentId ? { agentId } : {}) });
      return errorOutcome(why, code);
    };
    const given = asked.safeParse(raw);
    if (!given.success)
      return refuse("Give the host, and each call's method, path, query and body.", "bad_args");
    const { host, calls } = given.data;
    const session = identity.category === "session";
    if (!agentId || identity.personId || identity.checkOnly)
      return refuse("This work may not use a service's key.");
    // Work of its own or its chain's: nothing a schedule, another agent or a NanoBot began.
    if (!session && began !== "operator" && began !== "report")
      return refuse(
        "What began this turn may not use a service's key: only the operator's work may.",
      );
    const user = { agentId, session, ...(taskId ? { taskId } : {}) };
    const key = await this.options.keys.of(host, user);
    if (!key)
      return refuse(
        `There is no key for ${host} for this work. Ask the operator for it with action_ask, kind service.`,
        "no_key",
      );
    if (calls.some(({ body }) => bodyOverrides(body)))
      return refuse("A body that changes the call's method is not sent.", "bad_args");
    if (
      calls.some(
        ({ method, body }) => (method === "GET" || method === "HEAD") && body !== undefined,
      )
    )
      return refuse("A GET or a HEAD takes no body.", "bad_args");
    const writes = calls.filter((call) => !readsOnly(call));
    if (writes.length || !key.reads) {
      if (calls.length > 1 && calls.some(({ method }) => method === "DELETE"))
        return refuse("A DELETE goes alone: ask for it by itself.", "bad_args");
      // Only in a turn of the person's own, or the one that tells of what they did with this key
      // and nothing else: not when a file, a picture or another agent's words may say what to write.
      const theirs = began === "operator" || (began === "report" && serviceKey === key.id);
      const free =
        writes.length > 0 &&
        key.reads &&
        theirs &&
        !session &&
        !identity.files &&
        !writes.some(erases) &&
        (await this.options.keys.spendWrites(key.id, writes.length));
      if (!free) {
        const shown = { host, calls };
        if (!taskId) return refuse("A write needs a task of yours to be approved in.");
        if (JSON.stringify(shown).length > MAX_SERVICE_SHOWN)
          return refuse(
            `Nothing was sent: these calls are too long to show the operator whole. Ask for fewer at once, under ${MAX_SERVICE_SHOWN} characters in all.`,
            "too_large",
          );
        const permit = await this.options.permit({
          agentId,
          taskId,
          ...(sessionId ? { sessionId } : turnId ? { turnId } : {}),
          server: host,
          tool: "service_call",
          args: shown,
          service: { keyId: key.id },
        });
        if (!permit.ok) return refuse(permit.message, "needs_approval");
      }
    }
    const said: string[] = [];
    for (const [at, call] of calls.entries()) {
      // Removed, over or changed while it waited: nothing more goes out.
      const now = await this.options.keys.of(host, user);
      if (now?.id !== key.id || now.value !== key.value) {
        said.push(`${call.method} ${call.path}: not sent, as the key is gone.`);
        break;
      }
      const { text, fine } = await this.send(host, call, key);
      said.push(text);
      if (!fine && writes.length) {
        const left = calls.length - at - 1;
        if (left)
          said.push(`The other ${left} did not go out. Look at what happened before asking again.`);
        break;
      }
    }
    await this.options.keys.used(key.id).catch(() => {});
    return { ok: true, content: said.map((text) => ({ type: "text", text })) };
  }

  private async send(
    host: string,
    call: ServiceCallAsked,
    key: ServiceKey,
  ): Promise<{ text: string; fine: boolean }> {
    const what = `${call.method} ${call.path}`;
    const write = !readsOnly(call);
    try {
      const request = requestOf(host, call);
      const answer = await callService(
        { ...request, headers: { ...request.headers, ...headerOf(key) } },
        { ...this.options.reach, maxBytes: ANSWER_BYTES },
      );
      this.log.info("service call", { host, method: call.method, status: answer.status });
      const { status } = answer;
      const type = answer.type.toLowerCase();
      const redirect =
        status >= 300 && status < 400
          ? " It sends on to another address, which is not followed."
          : "";
      const binary =
        type !== "" &&
        !/^(?:text\/|application\/(?:[\w.+-]*json|[\w.+-]*xml|javascript|x-www-form-urlencoded|x-ndjson))/.test(
          type,
        );
      const clean = binary ? "" : hideKey(key.value, answer.body, answer.cut);
      const cut = answer.cut || clean.length > ANSWER_CHARS;
      const kind = hideKey(key.value, answer.type)
        .replace(/[^\x20-\x7e]/g, "")
        .slice(0, 100);
      return {
        fine: status >= 200 && status < 300,
        text: [
          `${what}: status ${status}${kind ? `, ${kind}` : ""}.${redirect}${binary ? " It is no text, so it is not shown." : ""}${cut ? " Only its start is here." : ""}`,
          ...(clean ? [markData(clean.slice(0, ANSWER_CHARS), host)] : []),
        ].join("\n"),
      };
    } catch (error) {
      const why = error instanceof CallError ? error.message : "The node failed.";
      if (!(error instanceof CallError)) this.log.error("a service call failed on the node", {});
      return {
        fine: false,
        text: `${what}: ${why}${write ? " It may have gone through: look before asking again." : ""}`,
      };
    }
  }
}
