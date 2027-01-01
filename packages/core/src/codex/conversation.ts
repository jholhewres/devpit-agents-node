import { clip, ends, num, obj, type ServerStatus, startedServers, str } from "../cli-output.ts";
import type { StreamItem, StreamResult } from "../engine.ts";
import { toolPrefix } from "../mcp/names.ts";
import type { InputBlock } from "../turn-images.ts";
import { notHeld, type Place, stillOn } from "./config.ts";
import { type Problem, problemOf } from "./problem.ts";

type Json = Record<string, unknown>;
type Answer = { result?: Json; error?: { message: string } };

const STATUS: Record<string, ServerStatus> = {
  connected: "connected",
  notStarted: "pending",
  starting: "pending",
  authenticationRequired: "needs_auth",
};
/** How Codex 0.177.4 says it has no conversation with the id it was asked to resume. */
const MISSING = /^(no rollout found for thread id|invalid session id)/;
const DEVPIT_FAILED = /required MCP servers failed to initialize: (?:.*; )?devpit:/;

/** What a turn may have in it. Anything else is something Codex did itself. */
const EXPECTED = new Set([
  "userMessage",
  "agentMessage",
  "reasoning",
  "plan",
  "mcpToolCall",
  "contextCompaction",
]);

const failed = (errorMessage: string, more: Partial<StreamResult> = {}): StreamItem => ({
  kind: "result",
  result: { ok: false, errorMessage, ...more },
});

/**
 * One process of `codex app-server`, spoken to as a command line is: what it says
 * becomes the node's items, and a message waits until its conversation is open.
 */
export class Conversation {
  private readonly answers = new Map<number, (answer: Answer) => StreamItem[]>();
  private readonly waiting: { text: string; blocks: InputBlock[] }[] = [];
  private asked = 0;
  private thread = "";
  private turn = "";
  private state: "opening" | "idle" | "busy" | "over" = "opening";
  private hungUp = false;
  private last = "";
  private used = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  private messages = 0;

  constructor(
    private readonly io: { write(message: object): void; end(): Promise<void> },
    private readonly options: {
      version: string;
      /** The conversation to go on with. */
      resume?: string;
      place: Place;
      /** The models the node took the tools from. */
      models: string[];
      /** The MCP servers it is given. */
      servers: string[];
      /** Told of each turn that failed, with what the provider wrote: for this computer only. */
      failed?: (problem: Problem, wrote: string) => void;
      /** What `thread/start` and `thread/resume` are given. */
      params: Json;
    },
  ) {
    const clientInfo = { name: "devpit", title: "devpit Agents", version: options.version };
    this.ask("initialize", { clientInfo, capabilities: null }, ({ error }) => {
      if (error) return this.never("Codex did not start.");
      this.io.write({ method: "initialized" });
      return this.check();
    });
  }

  say(text: string, blocks: InputBlock[] = []): void {
    if (this.state === "over") return;
    this.waiting.push({ text, blocks });
    this.next();
  }

  async hangUp(): Promise<void> {
    this.hungUp = true;
    await this.rest();
  }

  /** What one line of its output says. */
  take(line: string): StreamItem[] {
    let message: Json | undefined;
    try {
      message = obj(JSON.parse(line));
    } catch {}
    if (!message) return [];
    const method = str(message.method);
    const params = obj(message.params) ?? {};
    if (method && message.id !== undefined) this.refuse(message.id, method);
    else if (method) return this.told(method, params);
    const id = num(message.id);
    const answered = id === undefined || method ? undefined : this.answers.get(id);
    if (id === undefined || !answered) return [];
    this.answers.delete(id);
    const error = obj(message.error);
    return answered(
      error
        ? { error: { message: str(error.message) ?? "" } }
        : { result: obj(message.result) ?? {} },
    );
  }

  private ask(
    method: string,
    params: Json | undefined,
    then: (answer: Answer) => StreamItem[],
  ): void {
    const id = ++this.asked;
    this.answers.set(id, then);
    this.io.write({ id, method, params });
  }

  /** Nobody is there to answer, so the answer is no. */
  private refuse(id: unknown, method: string): void {
    const declined: Record<string, object> = {
      "item/commandExecution/requestApproval": { decision: "decline" },
      "item/fileChange/requestApproval": { decision: "decline" },
      "mcpServer/elicitation/request": { action: "decline", content: null, _meta: null },
    };
    const result = declined[method];
    this.io.write(
      result ? { id, result } : { id, error: { code: -32601, message: "Not answered here." } },
    );
  }

  /** Opens the conversation once it was seen that nothing on the computer wins over the node's settings. */
  private check(): StreamItem[] {
    const unless = (loose: string[], then: () => void): StreamItem[] => {
      if (loose.length) return this.looser([{ kind: "setup", tools: loose }]);
      then();
      return [];
    };
    this.ask("config/read", { includeLayers: false }, ({ result: read }) =>
      unless(read ? notHeld(read.config, this.options.place) : ["config"], () =>
        // A company's rules may force what its settings do not show.
        this.ask("configRequirements/read", undefined, ({ result: rules }) =>
          unless(rules?.requirements === null ? [] : ["the computer's own rules"], () =>
            this.ask("experimentalFeature/list", { limit: 1000 }, ({ result: listed }) =>
              unless(
                Array.isArray(listed?.data) && !listed.nextCursor
                  ? stillOn(listed.data)
                  : ["features"],
                () => this.begin(),
              ),
            ),
          ),
        ),
      ),
    );
    return [];
  }

  private begin(): void {
    const { resume, params } = this.options;
    this.ask(
      resume ? "thread/resume" : "thread/start",
      resume ? { ...params, threadId: resume, excludeTurns: true } : params,
      ({ result: thread, error }) => {
        if (error && resume && MISSING.test(error.message))
          return this.never("Codex has no such conversation.", { conversationMissing: true });
        if (error && DEVPIT_FAILED.test(error.message))
          return [
            { kind: "mcp", servers: [{ name: "devpit", status: "failed" }] },
            ...this.never("Codex could not connect to the devpit Agents MCP."),
          ];
        this.thread = str(obj(thread?.thread)?.id) ?? "";
        // Its own words may name an address or a setting with a secret in it.
        if (!this.thread) return this.never("Codex could not open the conversation.");
        this.ask(
          "mcpServerStatus/list",
          { threadId: this.thread, detail: "toolsAndAuthOnly", limit: 100 },
          (listed) => this.opened(thread ?? {}, listed),
        );
        return [];
      },
    );
  }

  private opened(thread: Json, { result }: Answer): StreamItem[] {
    if (!Array.isArray(result?.data))
      return this.never("Codex did not say which MCP servers it has.");
    const servers = result.data.flatMap((each) => {
      const name = str(obj(each)?.name);
      if (!name) return [];
      const status = STATUS[str(obj(each)?.runtimeStatus) ?? ""] ?? "failed";
      return [{ name, status, tools: Object.keys(obj(obj(each)?.tools) ?? {}) }];
    });
    const { type, networkAccess } = obj(thread.sandbox) ?? {};
    const held =
      thread.approvalPolicy === "never" && type === "readOnly" && networkAccess === false;
    const model = str(thread.model);
    const items: StreamItem[] = [
      {
        kind: "event",
        event: {
          kind: "init",
          cliSessionId: this.thread.slice(0, 128),
          ...(model ? { model: model.slice(0, 128) } : {}),
          ...startedServers(servers),
        },
      },
      {
        kind: "mcp",
        servers: servers.map(({ name, status }) => ({
          name,
          status: status === "needs_auth" ? "needs-auth" : status,
        })),
      },
      {
        kind: "setup",
        tools: [
          ...(result.nextCursor ? ["more MCP servers"] : []),
          ...servers.flatMap(({ name, tools }) =>
            tools.map((tool) => toolPrefix(name) + tool).sort(),
          ),
        ],
        permissionMode: held ? "dontAsk" : "(not held)",
      },
    ];
    const foreign = servers.some(({ name }) => !this.options.servers.includes(name));
    // One picked by Codex, or kept with the conversation, may come with tools of its own.
    if (!model || !this.options.models.includes(model))
      return [...items, ...this.never("Codex chose a model the node does not know.")];
    if (!held || result.nextCursor || foreign) return this.looser(items);
    this.state = "idle";
    this.next();
    void this.rest();
    return items;
  }

  /**
   * It runs with more than the node set. It does not list its own tools, so that counts
   * as one, for the node to judge; whatever the node makes of it, nothing is said to it.
   */
  private looser(items: StreamItem[]): StreamItem[] {
    return [...items, ...this.never("Codex does not run as the node set it.")];
  }

  /** Gives it the next message, when it can take one. */
  private next(): void {
    if (this.state !== "idle") return;
    const said = this.waiting.shift();
    if (!said) return;
    this.state = "busy";
    this.last = "";
    this.used = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    const input = [
      { type: "text", text: said.text, text_elements: [] },
      // It takes no PDF: a turn with one never gets here.
      ...said.blocks
        .filter((block) => block.type === "image")
        .map(({ source }) => ({
          type: "image",
          url: `data:${source.media_type};base64,${source.data}`,
        })),
    ];
    this.ask("turn/start", { threadId: this.thread, input }, ({ result, error }) => {
      if (!error) {
        this.turn = str(obj(result?.turn)?.id) ?? this.turn;
        return [];
      }
      return this.answered(failed("Codex did not take the message."));
    });
  }

  private answered(item: StreamItem): StreamItem[] {
    this.state = "idle";
    this.next();
    void this.rest();
    return [item];
  }

  /** It will answer nothing: its conversation could not be opened. */
  private never(message: string, more: Partial<StreamResult> = {}): StreamItem[] {
    this.state = "over";
    void this.io.end();
    return [failed(message, more)];
  }

  /** Ends once nothing more will be said and everything said was answered. */
  private async rest(): Promise<void> {
    if (!this.hungUp || this.waiting.length || this.state === "busy" || this.state === "over")
      return;
    this.state = "over";
    await this.io.end();
  }

  private told(method: string, params: Json): StreamItem[] {
    const item = obj(params.item) ?? {};
    switch (method) {
      case "turn/started":
        this.turn = str(obj(params.turn)?.id) ?? this.turn;
        return [];
      case "item/agentMessage/delta": {
        const text = str(params.delta);
        return text ? [{ kind: "event", event: { kind: "text_delta", text: clip(text) } }] : [];
      }
      case "item/started":
        return this.started(item);
      case "item/completed":
        return this.completed(item);
      case "thread/tokenUsage/updated":
        return params.turnId === this.turn ? this.spent(obj(obj(params.tokenUsage)?.last)) : [];
      case "turn/completed":
        return this.state === "busy" ? this.answered(this.resultOf(obj(params.turn))) : [];
      default:
        return [];
    }
  }

  private started(item: Json): StreamItem[] {
    const type = str(item.type) ?? "";
    if (!EXPECTED.has(type)) return [{ kind: "setup", tools: [type || "(unnamed)"] }];
    if (type !== "mcpToolCall") return [];
    const name = `${toolPrefix(str(item.server) ?? "")}${str(item.tool) ?? ""}`;
    return [
      {
        kind: "event",
        event: {
          kind: "tool_use",
          toolUseId: (str(item.id) ?? "").slice(0, 128),
          name: name.slice(0, 256),
          input: item.arguments ?? {},
        },
      },
    ];
  }

  private completed(item: Json): StreamItem[] {
    const type = str(item.type) ?? "";
    if (!EXPECTED.has(type)) return [{ kind: "setup", tools: [type || "(unnamed)"] }];
    if (type === "contextCompaction")
      return [{ kind: "event", event: { kind: "compacted", trigger: "auto" } }];
    if (type === "agentMessage") {
      const text = str(item.text);
      if (!text) return [];
      this.last = text;
      return [{ kind: "event", event: { kind: "text", text: clip(text, 256_000) } }];
    }
    if (type !== "mcpToolCall") return [];
    const result = obj(item.result);
    const content = Array.isArray(result?.content) ? result.content : [];
    const text = content
      .map((part) => str(obj(part)?.text) ?? "")
      .filter(Boolean)
      .join("\n");
    return [
      {
        kind: "event",
        event: {
          kind: "tool_result",
          toolUseId: (str(item.id) ?? "").slice(0, 128),
          isError: item.status !== "completed",
          // Codex's own words of a failure hold the server's address.
          text: ends(text || (item.error ? "The tool could not be reached." : "")),
        },
      },
    ];
  }

  private spent(last: Json | undefined): StreamItem[] {
    const of = (name: string) => Math.max(0, Math.floor(num(last?.[name]) ?? 0));
    const context = of("inputTokens");
    const cacheRead = of("cachedInputTokens");
    const cacheWrite = of("cacheWriteInputTokens");
    const input = Math.max(0, context - cacheRead - cacheWrite);
    const output = of("outputTokens");
    this.used.input += input;
    this.used.cacheRead += cacheRead;
    this.used.cacheWrite += cacheWrite;
    this.used.output += output;
    const id = `${this.turn}:${++this.messages}`;
    const counted = { input, cacheRead, cacheWrite, output };
    return [{ kind: "spent", id, tokens: input + cacheWrite + output, context, counted }];
  }

  private resultOf(turn: Json | undefined): StreamItem {
    const ok = turn?.status === "completed";
    const error = obj(turn?.error);
    const problem = ok ? undefined : problemOf(error);
    if (problem) this.options.failed?.(problem, str(error?.message) ?? "");
    const { input, output, cacheWrite } = this.used;
    return {
      kind: "result",
      result: {
        ok,
        ...(this.last ? { result: clip(this.last, 256_000) } : {}),
        cliSessionId: this.thread.slice(0, 128),
        usage: { inputTokens: input, outputTokens: output },
        ...(cacheWrite ? { cachedTokens: cacheWrite } : {}),
        tokens: { ...this.used },
        ...(problem
          ? {
              ...(problem.type === "unauthorized" ? { errorCode: "cli_login" as const } : {}),
              errorMessage: problem.message,
            }
          : {}),
      },
    };
  }
}
