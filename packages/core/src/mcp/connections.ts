import { type ConnectionServer, connectionTool, jsonValue } from "@devpit/protocol";
import { z } from "zod";
import type { Permit, WantedCall } from "../approvals.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { originOf } from "../secrets.ts";
import { McpConfigError } from "./config.ts";
import { flatten, markData } from "./data.ts";

/** The version this node speaks with a connections server. */
const VERSION = "2025-06-18";
const ANSWER_MAX = 8 * 1024 * 1024;
const MAX_TOOLS = 1000;
const MAX_PAGES = 20;

/** A read's name has one of these. */
const READ_WORDS = new Set([
  "GET",
  "LIST",
  "FETCH",
  "SEARCH",
  "READ",
  "FIND",
  "QUERY",
  "LOOKUP",
  "RETRIEVE",
  "DESCRIBE",
  "VIEW",
  "SHOW",
  "COUNT",
  "COMPARE",
  "DOWNLOAD",
]);
/**
 * Verbs that are nouns too: before the word of a read they say what is done
 * (`RUN_QUERY`), after it what is read (`GET_WORKFLOW_RUN`).
 */
const ACT_WORDS = new Set([
  "RUN",
  "SET",
  "RESET",
  "CLEAR",
  "EMPTY",
  "PURGE",
  "DROP",
  "CLOSE",
  "REOPEN",
  "LOCK",
  "UNLOCK",
  "WRITE",
  "SHARE",
  "UNSHARE",
  "PUBLISH",
  "ASSIGN",
  "UNASSIGN",
  "REVOKE",
  "GRANT",
  "SUBSCRIBE",
  "UNSUBSCRIBE",
  "START",
  "STOP",
  "TRIGGER",
  "DEPLOY",
  "IMPORT",
  "RESTORE",
  "DISMISS",
  "RESOLVE",
  "BLOCK",
  "UNBLOCK",
  "STAR",
  "UNSTAR",
  "FOLLOW",
  "UNFOLLOW",
  "PIN",
  "UNPIN",
  "CALL",
  "INVOKE",
]);
/** One of these joins a second thing the tool does, whatever its verb: `FIND_OR_BOOK_ROOM`. */
const JOIN_WORDS = new Set(["AND", "OR", "THEN"]);
/** A tool whose name has one of these writes, whatever its server says of it. */
const WRITE_WORDS = new Set([
  "SEND",
  "CREATE",
  "UPDATE",
  "DELETE",
  "POST",
  "REPLY",
  "REMOVE",
  "ADD",
  "INSERT",
  "PATCH",
  "UPLOAD",
  "MOVE",
  "ARCHIVE",
  "MERGE",
  "INVITE",
  "CANCEL",
  "FORWARD",
  "MODIFY",
  "EDIT",
  "MARK",
  "TRASH",
  "UNTRASH",
  "REPLACE",
  "RENAME",
  "TRANSFER",
  "ENABLE",
  "DISABLE",
  "EXECUTE",
  "RERUN",
  "SUBMIT",
  "APPROVE",
  "ACCEPT",
]);

const toolShape = z.object({
  name: connectionTool,
  title: z.string().max(256).optional().catch(undefined),
  description: z.string().max(16_000).optional().catch(undefined),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z
    .object({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
    })
    .optional()
    .catch(undefined),
});
type Tool = z.infer<typeof toolShape>;
const toolsPage = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().max(4096).optional(),
});
const toolCall = z.object({
  name: connectionTool,
  arguments: jsonValue
    .refine((v) => typeof v === "object" && v !== null && !Array.isArray(v))
    .optional(),
});
const callResult = z.object({
  content: z.array(z.looseObject({ type: z.string() })).default([]),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});

/** The words of a name, however it joins them; `URLs` and `imageURLs` keep their `s`. */
const wordsOf = (name: string) =>
  name
    .replace(/([A-Z]{2,})s(?![a-z])/g, "$1S")
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, (_, a, b, c) =>
      c ? `${c}_` : `${a}_${b}`,
    )
    .toUpperCase()
    .split(/[^A-Z0-9]+/);

/** Words of a tool that goes to the web, and of an argument that says where to. */
const WEB_WORDS = new Set(
  "URL URLS URI URIS WEB WEBPAGE WEBPAGES WEBSITE WEBSITES WEBHOOK BROWSER BROWSE SCRAPE SCRAPER CRAWL CRAWLER HTTP HTTPS INTERNET".split(
    " ",
  ),
);
const PLACE_WORDS = new Set(
  [...WEB_WORDS].concat(
    "LINK LINKS HREF SRC DOMAIN DOMAINS ENDPOINT HOST HOSTS IP IPS FEED".split(" "),
  ),
);
const PLACE_FORMATS =
  /^(?:ur[il]|iri|uri-reference|iri-reference|uri-template|(?:idn-)?hostname)$/i;
/** Of a schema, what is read: one that has more is taken for one that has a place in it. */
const MAX_SCHEMA = 5000;
/** A word that is an address or a host with more to it, run together (`IMAGEURL`, `HOSTNAME`); not `CURL`. */
const PLACE_JOINED = /^(?:(?:UR[IL]|HOST)S?[A-Z]|[A-Z]{2,}(?:UR[IL]|HOST)S?$)/;

/** Whether an input's name says it takes a place to go to. */
const isPlace = (name: string) =>
  /^(?:site|server)$/i.test(name) ||
  wordsOf(name).some((word) => PLACE_WORDS.has(word) || PLACE_JOINED.test(word));

/**
 * Whether a tool may go to an address its caller gives: what the caller knows
 * could leave with it, though the tool only reads.
 */
export function goesAnywhere(tool: { name: string; inputSchema: unknown }): boolean {
  if (wordsOf(tool.name).some((word) => WEB_WORDS.has(word) || PLACE_JOINED.test(word)))
    return true;
  // All of it, whatever an input is nested in.
  const parts = [tool.inputSchema];
  for (let i = 0; i < parts.length; i++) {
    if (parts.length > MAX_SCHEMA) return true;
    const part = parts[i];
    if (typeof part !== "object" || part === null) continue;
    const { properties, patternProperties, required, format, $ref } = part as Record<
      string,
      unknown
    >;
    if (typeof format === "string" && PLACE_FORMATS.test(format)) return true;
    // Kept somewhere else: what it takes is not known.
    if (typeof $ref === "string" && !$ref.startsWith("#")) return true;
    // Its inputs by name, by a pattern of names, or only named as needed.
    const names = [properties, patternProperties].flatMap((each) =>
      typeof each === "object" && each !== null ? Object.keys(each) : [],
    );
    if (Array.isArray(required)) for (const name of required) names.push(String(name));
    if (names.some(isPlace)) return true;
    for (const inner of Object.values(part)) parts.push(inner);
  }
  return false;
}

/** Whether a call of this tool only reads: its server must say so and its name agree. */
export function onlyReads(tool: Pick<Tool, "name" | "annotations">): boolean {
  const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
  const words = wordsOf(tool.name);
  const verb = words.find((word) => READ_WORDS.has(word) || ACT_WORDS.has(word));
  return (
    readOnlyHint === true &&
    destructiveHint !== true &&
    verb !== undefined &&
    READ_WORDS.has(verb) &&
    !words.some((word) => WRITE_WORDS.has(word) || JOIN_WORDS.has(word))
  );
}

/**
 * Whether a call goes without an approval: it only reads, and not at an address
 * its caller gives, where what the caller knows could leave with it.
 */
const unasked = (tool: Tool) => onlyReads(tool) && !goesAnywhere(tool);

/** Who a process is, as far as its calls to a connection need. */
export type ConnectionCaller = Omit<WantedCall, "server" | "tool" | "args"> & {
  /** NanoBot runs and status checks see only reads; writes are refused without asking. */
  onlyReads?: boolean;
};
export type ConnectionAnswer =
  | { result: Record<string, unknown> }
  | { error: { code: number; message: string } };

/** A refusal in the node's own words, which may go to the process and the log. */
class Unanswered extends Error {}

/** An error the server wrote: its text may quote anyone, so it is data, and never logged. */
class ServerError extends Error {
  constructor(
    readonly code: number,
    text: string,
  ) {
    super(text);
  }
}

/** A JSON value with every text in it, property names too, through `clean`. */
function cleaned(value: unknown, clean: (text: string) => string): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((each) => cleaned(each, clean));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, each]) => [clean(name), cleaned(each, clean)]),
  );
}

/** The messages an answer holds, one JSON body or the data of an event stream, each text through `clean`. */
function messagesIn(type: string, body: string, clean: (text: string) => string): unknown[] {
  const texts = type.includes("text/event-stream")
    ? body.split(/\r?\n\r?\n/).map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n"),
      )
    : [body];
  return texts.flatMap((text) => {
    try {
      return text ? [cleaned(JSON.parse(text), clean)] : [];
    } catch {
      return [];
    }
  });
}

async function bodyOf(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_MAX) throw new Unanswered("the answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const answerShape = z.object({
  id: z.number(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.number().catch(0), message: z.string().catch("") }).optional(),
});

/** One process's line to one connections server: the node is the client, the process never is. */
class Line {
  private ids = 0;
  private opened: Promise<{ session?: string }> | undefined;
  private tools: Map<string, Tool> | undefined;
  readonly closing = new AbortController();

  constructor(
    private readonly server: ConnectionServer,
    private readonly options: { fetch: typeof fetch; timeoutMs: number; version: string },
  ) {}

  private async post(body: object, session?: string): Promise<Response> {
    try {
      return await this.options.fetch(this.server.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.server.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": VERSION,
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...body }),
        // The token is for this address alone.
        redirect: "error",
        signal: AbortSignal.any([this.closing.signal, AbortSignal.timeout(this.options.timeoutMs)]),
      });
    } catch {
      // Its message may name the address.
      throw new Unanswered("devpit Agents could not be reached, or took too long");
    }
  }

  private async read(response: Response, id: number): Promise<Record<string, unknown>> {
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      throw new Unanswered("this connection is no longer open to this process");
    }
    const type = response.headers.get("content-type") ?? "";
    const body = await bodyOf(response).catch((error: Error) => {
      throw error instanceof Unanswered ? error : new Unanswered("the answer was cut short");
    });
    // Whatever it quotes, the process is not told where the cloud's server is nor with which token.
    const { origin, pathname } = new URL(this.server.url);
    // The longest first, so no part of one is left when another holds it.
    const secrets = [this.server.url, origin, this.server.token]
      .concat(pathname.length > 1 ? pathname : [])
      .sort((a, b) => b.length - a.length);
    const clean = (text: string) => secrets.reduce((t, s) => t.replaceAll(s, "[hidden]"), text);
    for (const message of messagesIn(type, body, clean)) {
      const answer = answerShape.safeParse(message);
      if (!answer.success || answer.data.id !== id) continue;
      if (answer.data.result) return answer.data.result;
      const { error } = answer.data;
      if (error) throw new ServerError(error.code, flatten(error.message).slice(0, 2000));
    }
    throw new Unanswered(`devpit Agents answered ${response.status}`);
  }

  private async open(): Promise<{ session?: string }> {
    const id = ++this.ids;
    const response = await this.post({
      id,
      method: "initialize",
      params: {
        protocolVersion: VERSION,
        capabilities: {},
        clientInfo: { name: "devpit-node", version: this.options.version },
      },
    });
    const session = response.headers.get("mcp-session-id") ?? undefined;
    await this.read(response, id);
    const said = await this.post({ method: "notifications/initialized" }, session);
    await said.body?.cancel().catch(() => {});
    return session ? { session } : {};
  }

  private async request(method: string, params: object): Promise<Record<string, unknown>> {
    for (let again = false; ; again = true) {
      this.opened ??= this.open();
      const { session } = await this.opened.catch((error: Error) => {
        this.opened = undefined;
        throw error;
      });
      const id = ++this.ids;
      const response = await this.post({ id, method, params }, session);
      // The server forgot this client before it looked at the request: begin again, once.
      if (response.status === 404 && !again) {
        await response.body?.cancel().catch(() => {});
        this.opened = undefined;
        continue;
      }
      return this.read(response, id);
    }
  }

  async list(): Promise<Map<string, Tool>> {
    const found = new Map<string, Tool>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const raw = await this.request("tools/list", cursor ? { cursor } : {});
      const read = toolsPage.safeParse(raw);
      if (!read.success) throw new Unanswered("the list of tools cannot be read");
      for (const each of read.data.tools) {
        const tool = toolShape.safeParse(each);
        if (tool.success && found.size < MAX_TOOLS) found.set(tool.data.name, tool.data);
      }
      cursor = read.data.nextCursor;
      if (!cursor) break;
    }
    this.tools = found;
    return found;
  }

  /** A tool by name, asking again when the list at hand does not have it. */
  async tool(name: string): Promise<Tool | undefined> {
    return this.tools?.get(name) ?? (await this.list()).get(name);
  }

  call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("tools/call", { name, arguments: args });
  }
}

const said = (...texts: string[]): ConnectionAnswer => ({
  result: { content: texts.map((text) => ({ type: "text", text })), isError: true },
});

/**
 * A tool's answer as its process reads it: what others wrote is marked as data.
 * With `textMax` it is text alone, and no more of it than that.
 */
function marked(
  raw: Record<string, unknown>,
  source: string,
  textMax?: number,
): { failed: boolean; answer: ConnectionAnswer } {
  const read = callResult.safeParse(raw);
  if (!read.success) return { failed: true, answer: said("The service's answer cannot be read.") };
  const { content, structuredContent, isError } = read.data;
  if (textMax !== undefined) {
    const all = content
      .map((part) => (typeof part.text === "string" ? part.text : `[${part.type} left out]`))
      .concat(content.length ? [] : JSON.stringify(structuredContent ?? {}))
      .join("\n");
    const text = all.length > textMax ? `${all.slice(0, textMax)}\n[cut: there was more]` : all;
    return {
      failed: isError === true,
      answer: {
        result: {
          content: [{ type: "text", text: markData(text, source) }],
          isError: isError === true,
        },
      },
    };
  }
  const parts = content.map((part) => {
    if ((part.type === "image" || part.type === "audio") && typeof part.data === "string")
      return { type: part.type, data: part.data, mimeType: String(part.mimeType ?? "") };
    const text = part.type === "text" && typeof part.text === "string" ? part.text : undefined;
    return { type: "text", text: markData(text ?? JSON.stringify(part), source) };
  });
  if (!parts.length)
    parts.push({ type: "text", text: markData(JSON.stringify(structuredContent ?? {}), source) });
  return {
    failed: isError === true,
    answer: { result: { content: parts, isError: isError === true } },
  };
}

/**
 * The operator's outside services, as the processes that may use them see them
 * (docs/protocol.md, Connections). The node is the client of the cloud's
 * server and keeps its address and token; a process reaches it only through
 * here, with its own token, so no write goes out without an approval.
 */
export class ConnectionRelay {
  private readonly lines = new Map<string, Map<string, Line>>();
  private readonly log: Logger;

  constructor(
    private readonly options: {
      /** The cloud this node is paired with: the only place a connection may be. */
      cloud: string;
      version: string;
      permit: (call: WantedCall) => Promise<Permit>;
      /** How much of an answer a process is given, which is then text alone; all of it without this. */
      textMax?: number;
      logger?: Logger;
      fetch?: typeof fetch;
      timeoutMs?: number;
    },
  ) {
    this.log = options.logger ?? silentLogger;
  }

  /** Gives the process holding `token` its connections, in place of any it had. */
  open(token: string, servers: ConnectionServer[]): void {
    const home = originOf(this.options.cloud);
    for (const server of servers)
      if (!home || originOf(server.url) !== home)
        throw new McpConfigError(
          `The connections server ${server.name} is not at the devpit Agents this node is paired with.`,
          "mcp_not_allowed",
        );
    this.close(token);
    if (!servers.length) return;
    const line = (server: ConnectionServer) =>
      new Line(server, {
        fetch: this.options.fetch ?? fetch,
        // The service has two minutes to answer the cloud.
        timeoutMs: this.options.timeoutMs ?? 130_000,
        version: this.options.version,
      });
    this.lines.set(token, new Map(servers.map((s) => [s.name, line(s)])));
  }

  close(token: string): void {
    for (const line of this.lines.get(token)?.values() ?? []) line.closing.abort();
    this.lines.delete(token);
  }

  has(token: string, name: string): boolean {
    return this.lines.get(token)?.has(name) ?? false;
  }

  /** Answers one request a process made of the connections server `name`. */
  async answer(
    token: string,
    name: string,
    caller: ConnectionCaller,
    method: string,
    params: Record<string, unknown>,
  ): Promise<ConnectionAnswer> {
    const line = this.lines.get(token)?.get(name);
    if (!line) return { error: { code: -32001, message: "No such connection." } };
    if (method === "tools/list") {
      try {
        const tools = [...(await line.list()).values()]
          .filter((tool) => !caller.onlyReads || unasked(tool))
          .map((tool) => ({
            ...tool,
            annotations: { readOnlyHint: unasked(tool) },
          }));
        return { result: { tools } };
      } catch (error) {
        const why =
          error instanceof Unanswered
            ? error.message
            : error instanceof ServerError
              ? `its server answered an error (${error.code})`
              : "the node failed";
        this.log.warn("could not list a connection's tools", { server: name, why });
        return { error: { code: -32002, message: `The connection did not answer: ${why}.` } };
      }
    }
    if (method !== "tools/call") return { error: { code: -32601, message: "Method not found" } };
    const call = toolCall.safeParse(params);
    const tool = call.data?.name;
    /** Which tool, for whom and how it went: never what it was asked or said. */
    const record = (outcome: "ok" | "failed" | "refused", fields: Record<string, string> = {}) =>
      this.log.info("connection call", {
        server: name,
        ...(tool ? { tool } : {}),
        outcome,
        ...fields,
        agentId: caller.agentId,
        ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
        ...(caller.turnId ? { turnId: caller.turnId } : {}),
      });
    if (!call.success || !tool) {
      record("refused", { why: "bad arguments" });
      return { error: { code: -32602, message: "A tool's name, and its arguments as an object." } };
    }
    const args = (call.data.arguments ?? {}) as Record<string, unknown>;
    try {
      const known = await line.tool(tool);
      if (!known) {
        record("refused", { why: "unknown tool" });
        return said(`${tool} is not one of this agent's tools.`);
      }
      let connection: string | undefined;
      if (!unasked(known)) {
        if (caller.onlyReads) {
          const why = caller.turnId ? "a status check only reads" : "a NanoBot only reads";
          record("refused", { why });
          return said(`Not done: ${why}.`);
        }
        const { onlyReads: _, ...asking } = caller;
        const permit = await this.options.permit({ ...asking, server: name, tool, args });
        if (!permit.ok) {
          record("refused", { why: "no approval" });
          return said(permit.message);
        }
        connection = permit.grant.connection;
        // It may have been stopped while it waited.
        if (this.lines.get(token)?.get(name) !== line) {
          record("refused", { why: "stopped while it waited" });
          return said(`${tool} did not run.`);
        }
      }
      const { failed, answer } = marked(
        await line.call(tool, args),
        `${name}:${tool}`,
        this.options.textMax,
      );
      record(failed ? "failed" : "ok", connection ? { connection } : {});
      return answer;
    } catch (error) {
      record("failed");
      if (error instanceof ServerError)
        return said(
          `${tool} failed at the service. If it writes, check before trying again. What it answered:`,
          markData(error.message, `${name}:${tool}`),
        );
      if (error instanceof Unanswered)
        return said(
          `${tool} did not answer: ${error.message}. If it writes, check before trying again.`,
        );
      this.log.error("connection call failed on the node", { error: (error as Error).message });
      return said(`${tool} failed on the node.`);
    }
  }
}
