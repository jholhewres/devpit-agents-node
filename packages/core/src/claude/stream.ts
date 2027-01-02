import type { TurnEvent } from "@devpit/protocol";
import { clip, ends, num, obj, type ServerStatus, startedServers, str } from "../cli-output.ts";
import type { Counted, StreamItem } from "../engine.ts";
import { toolPrefix } from "../mcp/names.ts";

/**
 * How the CLI says it has no conversation with the id it was asked to resume
 * (Claude Code 2.1.345, `errors` of its result line; guarded by real-claude.test.ts).
 */
export const CONVERSATION_MISSING = "No conversation found";

/** How the CLI says it has no login to answer with (Claude Code 2.1.353; older ones only in words). */
const NO_LOGIN = { error: "no_credential", text: "Not logged in" };

/** How the CLI says that it never reached its API. */
const UNREACHABLE = /^API Error: (?:Can't reach the API server|Unable to connect|Connection error)/;

type InitEvent = Extract<TurnEvent, { kind: "init" }>;

const STATUS: Record<string, ServerStatus> = {
  connected: "connected",
  failed: "failed",
  "needs-auth": "needs_auth",
  pending: "pending",
};
/** The MCP servers the CLI started with, each with the tools it offers, as far as the wire takes them. */
function startedWith(init: Record<string, unknown>): Pick<InitEvent, "mcp"> {
  if (!Array.isArray(init.mcp_servers)) return {};
  const tools = (Array.isArray(init.tools) ? init.tools : []).filter(
    (t): t is string => typeof t === "string" && t.startsWith("mcp__") && t.length <= 256,
  );
  // The ones that work first: what does not fit is what the turn has no use for.
  const order = [...init.mcp_servers].sort(
    (a, b) => Number(obj(b)?.status === "connected") - Number(obj(a)?.status === "connected"),
  );
  return startedServers(
    order.map((each) => {
      const name = str(obj(each)?.name) ?? "";
      const prefix = toolPrefix(name);
      return {
        name,
        status: STATUS[str(obj(each)?.status) ?? ""],
        tools: tools
          .filter((t) => t.startsWith(prefix) && t.length > prefix.length)
          .map((t) => t.slice(prefix.length)),
      };
    }),
  );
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

/** The cache's two lifetimes, each only when the CLI told it. */
const lifetimes = (fiveMinutes: unknown, hour: unknown) => {
  const [short, long] = [num(fiveMinutes), num(hour)];
  return {
    ...(short === undefined ? {} : { cacheWrite5m: Math.max(0, Math.floor(short)) }),
    ...(long === undefined ? {} : { cacheWrite1h: Math.max(0, Math.floor(long)) }),
  };
};

/** `modelUsage` of a result: a running total of the process, helpers and searches included. */
function modelsOf(all: Record<string, unknown>): Record<string, Counted> {
  return Object.fromEntries(
    Object.entries(all).flatMap(([model, each]) => {
      const usage = obj(each);
      if (!usage) return [];
      const of = (name: string) => Math.max(0, Math.floor(num(usage[name]) ?? 0));
      const counted: Counted = {
        input: of("inputTokens"),
        cacheRead: of("cacheReadInputTokens"),
        cacheWrite: of("cacheCreationInputTokens"),
        // Claude Code 2.1.358 tells them; older ones leave them out.
        ...lifetimes(
          usage.cacheCreationEphemeral5mInputTokens,
          usage.cacheCreationEphemeral1hInputTokens,
        ),
        output: of("outputTokens"),
      };
      return [[model, counted]];
    }),
  );
}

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
      const usage = obj(message.usage);
      const { input, cacheRead, cacheWrite, output } = tokensOf(usage);
      const context = input + cacheRead + cacheWrite;
      const model = str(message.model);
      const written = obj(usage?.cache_creation);
      items.push({
        kind: "spent",
        id,
        tokens: input + cacheWrite + output,
        context,
        // Not its output: what stands there was counted before the message was written.
        counted: {
          ...(model ? { model } : {}),
          input,
          cacheRead,
          cacheWrite,
          ...lifetimes(written?.ephemeral_5m_input_tokens, written?.ephemeral_1h_input_tokens),
        },
      });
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
    const models = obj(value.modelUsage);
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
        ...(models ? { models: modelsOf(models) } : {}),
        ...(isError
          ? {
              // `errors` quotes what its servers wrote: only the kind of failure is told.
              errorMessage: clip(
                result ??
                  (str(value.subtype)
                    ? `The CLI ended the turn: ${str(value.subtype)}.`
                    : "The CLI reported an error."),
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
