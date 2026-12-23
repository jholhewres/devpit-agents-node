import { cliServerName, type TurnEvent } from "@devpit/protocol";
import { toolPrefix } from "./servers.ts";

const MAX_TEXT = 64_000;
const clip = (text: string, max = MAX_TEXT) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** What a tool returned is shown, not kept: its start and its end say what it did. */
const TOOL_END = 8000;
const ends = (text: string) =>
  text.length > 2 * TOOL_END
    ? `${text.slice(0, TOOL_END)}\n… ${text.length - 2 * TOOL_END} characters left out …\n${text.slice(-TOOL_END)}`
    : text;

/**
 * How the CLI says it has no conversation with the id it was asked to resume
 * (Claude Code 2.1.345, `errors` of its result line; guarded by real-claude.test.ts).
 */
export const CONVERSATION_MISSING = "No conversation found";

/** How the CLI says it has no login to answer with (Claude Code 2.1.353; older ones only in words). */
const NO_LOGIN = { error: "no_credential", text: "Not logged in" };

/** How the CLI says that it never reached its API. */
const UNREACHABLE = /^API Error: (?:Can't reach the API server|Unable to connect|Connection error)/;

export type StreamResult = {
  ok: boolean;
  result?: string;
  cliSessionId?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  /** Input read for the first time and put in the CLI's cache; not in `usage`. */
  cachedTokens?: number;
  /** Every token of the run, by how it was read; only for the node's own log. */
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  errorMessage?: string;
  /** Why the node stopped the CLI, when it did: the cloud says it in the operator's language. */
  errorCode?: "cli_not_isolated" | "cli_extra_mcp" | "cli_no_devpit_mcp";
  /** The CLI found no conversation with the id it was asked to resume. */
  conversationMissing?: boolean;
  /** Tools it called that nothing let it run. */
  denied?: string[];
  /** The CLI had no login to answer with. */
  noLogin?: boolean;
  /** Its API could not be reached at all: the network, not an answer. */
  unreachable?: boolean;
};

type InitEvent = Extract<TurnEvent, { kind: "init" }>;

export type StreamItem =
  | { kind: "event"; event: TurnEvent }
  | { kind: "result"; result: StreamResult }
  | { kind: "mcp"; servers: { name: string; status: string }[] }
  /**
   * What one message of the model's took: what it read for the first time and what
   * it wrote, not what it read again. `context` is all it was given, read again or not.
   * Told again, by the same id, with each part of it.
   */
  | { kind: "spent"; id: string; tokens: number; context?: number }
  /** The addresses that a search of the CLI's own found, before its `tool_result`. */
  | { kind: "found"; toolUseId: string; urls: string[] }
  /** What the CLI says it started with: its tools and permission mode. */
  | { kind: "setup"; tools?: string[]; permissionMode?: string };

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const STATUS: Record<string, "connected" | "failed" | "needs_auth" | "pending"> = {
  connected: "connected",
  failed: "failed",
  "needs-auth": "needs_auth",
  pending: "pending",
};
const MAX_SERVERS = 64;
/** Over all servers: names only, but an operator may have hundreds. */
const MAX_TOOLS = 512;

/** The MCP servers the CLI started with, each with the tools it offers, as far as the wire takes them. */
function startedWith(init: Record<string, unknown>): Pick<InitEvent, "mcp"> {
  if (!Array.isArray(init.mcp_servers)) return {};
  const tools = (Array.isArray(init.tools) ? init.tools : []).filter(
    (t): t is string => typeof t === "string" && t.startsWith("mcp__") && t.length <= 256,
  );
  let room = MAX_TOOLS;
  // The ones that work first: what does not fit is what the turn has no use for.
  const order = [...init.mcp_servers].sort(
    (a, b) => Number(obj(b)?.status === "connected") - Number(obj(a)?.status === "connected"),
  );
  const mcp = order.flatMap((each) => {
    const name = cliServerName.safeParse(obj(each)?.name).data;
    const status = STATUS[str(obj(each)?.status) ?? ""];
    if (!name || !status) return [];
    const prefix = toolPrefix(name);
    const own = tools
      .filter((t) => t.startsWith(prefix) && t.length > prefix.length)
      .map((t) => t.slice(prefix.length))
      .slice(0, room);
    room -= own.length;
    return [{ name, status, tools: own }];
  });
  return { mcp: mcp.slice(0, MAX_SERVERS) };
}

const tokensOf = (usage: Record<string, unknown> | undefined) => {
  const of = (name: string) => Math.max(0, Math.floor(num(usage?.[name]) ?? 0));
  return {
    input: of("input_tokens"),
    cacheRead: of("cache_read_input_tokens"),
    cacheWrite: of("cache_creation_input_tokens"),
    output: of("output_tokens"),
  };
};

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => str(obj(part)?.text) ?? "")
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Reads one line of Claude Code's stream-json output into turn events.
 * Anything that is not a JSON object of a known shape is ignored.
 */
export function parseStreamLine(line: string): StreamItem[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return [];
  let value: Record<string, unknown> | undefined;
  try {
    value = obj(JSON.parse(trimmed));
  } catch {
    return [];
  }
  if (!value) return [];
  const type = str(value.type);
  const items: StreamItem[] = [];

  if (type === "system" && value.subtype === "init") {
    const sessionId = str(value.session_id);
    if (sessionId) {
      const model = str(value.model);
      items.push({
        kind: "event",
        event: {
          kind: "init",
          cliSessionId: sessionId.slice(0, 128),
          ...(model ? { model: model.slice(0, 128) } : {}),
          ...startedWith(value),
        },
      });
    }
    if (Array.isArray(value.mcp_servers)) {
      const servers = value.mcp_servers
        .map((s) => obj(s))
        .filter((s): s is Record<string, unknown> => s !== undefined)
        .map((s) => ({ name: str(s.name) ?? "", status: str(s.status) ?? "" }));
      items.push({ kind: "mcp", servers });
    }
    const permissionMode = str(value.permissionMode);
    items.push({
      kind: "setup",
      ...(Array.isArray(value.tools) ? { tools: value.tools.map((t) => String(t)) } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    });
    return items;
  }

  // The CLI compacted its conversation: what it was told before may be gone from it.
  if (type === "system" && value.subtype === "compact_boundary") {
    const trigger = str(obj(value.compact_metadata)?.trigger);
    return [
      {
        kind: "event",
        event: {
          kind: "compacted",
          ...(trigger === "manual" || trigger === "auto" ? { trigger } : {}),
        },
      },
    ];
  }

  if (type === "stream_event") {
    const event = obj(value.event);
    const delta = obj(event?.delta);
    if (event?.type === "content_block_delta" && delta?.type === "text_delta") {
      const text = str(delta.text);
      if (text) items.push({ kind: "event", event: { kind: "text_delta", text: clip(text) } });
    }
    return items;
  }

  if (type === "assistant") {
    const message = obj(value.message);
    const id = str(message?.id);
    if (id && message?.usage) {
      const { input, cacheRead, cacheWrite, output } = tokensOf(obj(message.usage));
      const context = input + cacheRead + cacheWrite;
      items.push({ kind: "spent", id, tokens: input + cacheWrite + output, context });
    }
    const content = message?.content;
    if (!Array.isArray(content)) return items;
    for (const part of content.map(obj)) {
      if (!part) continue;
      if (part.type === "text" && str(part.text)) {
        items.push({
          kind: "event",
          event: { kind: "text", text: clip(str(part.text) ?? "", 256_000) },
        });
      } else if (part.type === "tool_use") {
        items.push({
          kind: "event",
          event: {
            kind: "tool_use",
            toolUseId: (str(part.id) ?? "").slice(0, 128),
            name: (str(part.name) ?? "").slice(0, 256),
            input: part.input ?? {},
          },
        });
      }
    }
    return items;
  }

  if (type === "user") {
    const content = obj(value.message)?.content;
    if (!Array.isArray(content)) return [];
    const { results } = obj(value.tool_use_result) ?? {};
    const toolUseId = str(obj(content[0])?.tool_use_id);
    if (Array.isArray(results) && content.length === 1 && toolUseId)
      items.push({
        kind: "found",
        toolUseId: toolUseId.slice(0, 128),
        // Beside them are texts of the model that searched, which are none of the web's.
        urls: results
          .flatMap((result) => obj(result)?.content ?? [])
          .flatMap((page) => str(obj(page)?.url) ?? []),
      });
    for (const part of content.map(obj)) {
      if (part?.type !== "tool_result") continue;
      items.push({
        kind: "event",
        event: {
          kind: "tool_result",
          toolUseId: (str(part.tool_use_id) ?? "").slice(0, 128),
          isError: part.is_error === true,
          text: ends(toolResultText(part.content)),
        },
      });
    }
    return items;
  }

  if (type === "result") {
    const usage = obj(value.usage);
    const input = num(usage?.input_tokens);
    const output = num(usage?.output_tokens);
    const cost = num(value.total_cost_usd);
    const isError = value.is_error === true || (str(value.subtype) ?? "success") !== "success";
    const result = str(value.result);
    const sessionId = str(value.session_id);
    const errors = Array.isArray(value.errors)
      ? value.errors.filter((e): e is string => typeof e === "string")
      : [];
    // Only a run that did nothing: a conversation that ran a turn was found.
    const missing =
      isError &&
      num(value.num_turns) === 0 &&
      errors.some((e) => e.startsWith(CONVERSATION_MISSING));
    const denied = Array.isArray(value.permission_denials)
      ? value.permission_denials.flatMap((one) => str(obj(one)?.tool_name)?.slice(0, 200) ?? [])
      : [];
    const noLogin =
      isError && (value.api_error === NO_LOGIN.error || result?.startsWith(NO_LOGIN.text) === true);
    items.push({
      kind: "result",
      result: {
        ok: !isError,
        ...(result !== undefined ? { result: clip(result, 256_000) } : {}),
        ...(sessionId ? { cliSessionId: sessionId.slice(0, 128) } : {}),
        ...(input !== undefined && output !== undefined
          ? {
              usage: {
                inputTokens: Math.floor(input),
                outputTokens: Math.floor(output),
                ...(cost !== undefined ? { costUsd: cost } : {}),
              },
            }
          : {}),
        ...(num(usage?.cache_creation_input_tokens)
          ? { cachedTokens: Math.floor(num(usage?.cache_creation_input_tokens) ?? 0) }
          : {}),
        ...(usage ? { tokens: tokensOf(usage) } : {}),
        ...(isError
          ? {
              errorMessage: clip(
                result ?? errors[0] ?? str(value.subtype) ?? "The CLI reported an error.",
                2000,
              ),
            }
          : {}),
        ...(missing ? { conversationMissing: true } : {}),
        ...(noLogin ? { noLogin } : {}),
        ...(denied.length ? { denied } : {}),
        ...(isError && UNREACHABLE.test(result ?? "") ? { unreachable: true } : {}),
      },
    });
  }
  return items;
}

/**
 * Splits a byte stream into lines, holding at most `maxLine` characters of an
 * unfinished line. Stops when `signal` aborts, even if a child still holds the pipe.
 */
export async function* lines(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  maxLine = 4 * 1024 * 1024,
): AsyncGenerator<string> {
  const reader = stream.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let dropping = false;
  try {
    for (;;) {
      if (signal?.aborted) break;
      const { value, done } = await reader
        .read()
        .catch(() => ({ value: undefined, done: true as const }));
      if (done || !value) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!dropping) yield line;
        dropping = false;
        index = buffer.indexOf("\n");
      }
      if (buffer.length > maxLine) {
        buffer = "";
        dropping = true;
      }
    }
    if (buffer && !dropping && !signal?.aborted) yield buffer;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
