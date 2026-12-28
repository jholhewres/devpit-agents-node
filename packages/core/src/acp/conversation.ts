import { clip, ends, num, obj, startedServers, str } from "../cli-output.ts";
import type { StreamItem, StreamResult } from "../engine.ts";
import { toolPrefix } from "../mcp/names.ts";
import type { InputBlock } from "../turn-images.ts";
import type { AcpManifest } from "./manifest.ts";

type Json = Record<string, unknown>;
type Failure = { code?: number; message: string; data?: unknown };
type Answer = { result?: Json; error?: Failure };

/** The one version the node speaks. */
const VERSION = 1;
/** `Resource not found`, as the protocol numbers it. */
const NOT_FOUND = -32002;
const AUTH_REQUIRED = -32000;

const failed = (errorMessage: string, more: Partial<StreamResult> = {}): StreamItem => ({
  kind: "result",
  result: { ok: false, errorMessage, ...more },
});

/**
 * One process of a CLI that speaks the Agent Client Protocol, spoken to as a command line
 * is: what it says becomes the node's items, and a message waits until its conversation is
 * open. The protocol holds nobody in, so nothing here is a wall: the process is started
 * closed in, and what it does with a tool it was not given ends it.
 */
export class AcpConversation {
  private readonly answers = new Map<number, (answer: Answer) => StreamItem[]>();
  private readonly waiting: { text: string; blocks: InputBlock[] }[] = [];
  private asked = 0;
  private session = "";
  private state: "opening" | "idle" | "busy" | "over" = "opening";
  private hungUp = false;
  /** What it says now, and the last whole thing it said. */
  private saying = { id: "", text: "" };
  private last = "";
  private context: number | undefined;
  private turns = 0;
  /** The names its calls came by, as a later word on one may leave it out. */
  private readonly calls = new Map<string, { name: string; told: boolean; ended: boolean }>();

  constructor(
    private readonly io: { write(message: object): void; end(): Promise<void> },
    private readonly options: {
      manifest: AcpManifest;
      version: string;
      cwd: string;
      model: string;
      /** The conversation to go on with. */
      resume?: string;
      servers: string[];
      /** Settles once the CLI asked the devpit MCP what tools it has; false when it did not. */
      reached: () => Promise<boolean>;
      /** Gives items that no line of the CLI's brought. */
      push: (items: StreamItem[]) => void;
      /** Told of each failure as the CLI worded it: for this computer only. */
      failed?: (wrote: string) => void;
    },
  ) {
    const clientInfo = { name: "devpit", title: "devpit Agents", version: options.version };
    // No capability of the node's own: it opens no file and runs no command for a CLI.
    this.ask(
      "initialize",
      { protocolVersion: VERSION, clientCapabilities: {}, clientInfo },
      (answer) => this.met(answer),
    );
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
    if (this.state === "over") return [];
    let message: Json | undefined;
    try {
      message = obj(JSON.parse(line));
    } catch {}
    if (!message) return [];
    const method = str(message.method);
    const params = obj(message.params) ?? {};
    if (method && message.id !== undefined) return this.request(message.id, method, params);
    if (method) return method === "session/update" ? this.update(params) : [];
    const id = num(message.id);
    const answered = id === undefined ? undefined : this.answers.get(id);
    if (id === undefined || !answered) return [];
    this.answers.delete(id);
    const error = obj(message.error);
    if (!error) return answered({ result: obj(message.result) ?? {} });
    const failure = { code: num(error.code), message: str(error.message) ?? "", data: error.data };
    return answered({ error: failure as Failure });
  }

  private ask(method: string, params: Json, then: (answer: Answer) => StreamItem[]): void {
    const id = ++this.asked;
    this.answers.set(id, then);
    this.io.write({ jsonrpc: "2.0", id, method, params });
  }

  /** It asks for a permission or for something of the computer's: the answer is no. */
  private request(id: unknown, method: string, params: Json): StreamItem[] {
    if (method !== "session/request_permission") {
      const error = { code: -32601, message: "Not answered here." };
      this.io.write({ jsonrpc: "2.0", id, error });
      return [];
    }
    const options = Array.isArray(params.options) ? params.options.map(obj) : [];
    const no = str(options.find((each) => each?.kind === "reject_once")?.optionId);
    const outcome = no ? { outcome: "selected", optionId: no } : { outcome: "cancelled" };
    this.io.write({ jsonrpc: "2.0", id, result: { outcome } });
    return [];
  }

  private met({ result, error }: Answer): StreamItem[] {
    const { manifest, resume, cwd } = this.options;
    const { name } = manifest;
    if (error || !result) return this.never(`${name} did not start.`);
    if (result.protocolVersion !== VERSION)
      return this.never(`${name} on this computer speaks another version of its protocol.`);
    if (resume && !obj(obj(result.agentCapabilities)?.sessionCapabilities)?.resume)
      return this.never(`${name} on this computer cannot go on with a conversation.`);
    this.ask(
      resume ? "session/resume" : "session/new",
      // The servers are in its settings, where they can be held to what the node wrote.
      { cwd, mcpServers: [], ...(resume ? { sessionId: resume } : {}) },
      (answer) => this.opened(answer),
    );
    return [];
  }

  private opened({ result, error }: Answer): StreamItem[] {
    const { manifest, resume, model } = this.options;
    if (error) {
      this.options.failed?.(error.message);
      if (resume && (error.code === NOT_FOUND || /not found/i.test(error.message)))
        return this.never(`${manifest.name} has no such conversation.`, {
          conversationMissing: true,
        });
      if (error.code === AUTH_REQUIRED) return this.never(`${manifest.name} has no key to use.`);
      return this.never(`${manifest.name} could not open the conversation.`);
    }
    this.session = resume ?? str(result?.sessionId) ?? "";
    if (!this.session) return this.never(`${manifest.name} could not open the conversation.`);
    return this.choose(result, [
      ["mode", manifest.mode],
      ["model", model],
    ]);
  }

  /** Holds it to the node's mode and the agent's model: a conversation may come with others. */
  private choose(told: Json | undefined, wanted: [string, string][]): StreamItem[] {
    const options = Array.isArray(told?.configOptions) ? told.configOptions.map(obj) : [];
    for (const [id, value] of wanted) {
      const option = options.find((each) => each?.id === id);
      if (option?.currentValue === value) continue;
      const { name } = this.options.manifest;
      const known = Array.isArray(option?.options) ? option.options : [];
      if (!known.some((each) => obj(each)?.value === value))
        return this.never(
          id === "model"
            ? `${name} on this computer does not know the model ${value}.`
            : `${name} does not run as the node set it.`,
          id === "model" ? { errorCode: "model_unknown" } : {},
        );
      this.ask(
        "session/set_config_option",
        { sessionId: this.session, configId: id, value },
        ({ result, error }) =>
          error
            ? this.never(`${name} did not take its ${id}.`)
            : this.choose(
                result,
                // One change is tried once: what stays another way is not asked for again.
                wanted.filter(([each]) => each !== id),
              ),
      );
      return [];
    }
    void this.begin();
    return [];
  }

  private async begin(): Promise<void> {
    const reached = await this.options.reached();
    if (this.state !== "opening") return;
    const { servers, model } = this.options;
    const status = (name: string) =>
      name === "devpit" ? (reached ? "connected" : "failed") : "pending";
    this.options.push([
      {
        kind: "event",
        event: {
          kind: "init",
          cliSessionId: this.session.slice(0, 128),
          model: model.slice(0, 128),
          ...startedServers(servers.map((name) => ({ name, status: status(name), tools: [] }))),
        },
      },
      { kind: "mcp", servers: servers.map((name) => ({ name, status: status(name) })) },
      // It lists none of its tools. Those it has are denied by its settings, and one that ran
      // all the same is told here, by `update`.
      { kind: "setup", tools: [], permissionMode: "dontAsk" },
    ]);
    if (!reached) {
      this.options.push(
        this.never(`${this.options.manifest.name} could not connect to the devpit Agents MCP.`),
      );
      return;
    }
    this.state = "idle";
    this.next();
    await this.rest();
  }

  /** Gives it the next message, when it can take one. */
  private next(): void {
    if (this.state !== "idle") return;
    const said = this.waiting.shift();
    if (!said) return;
    this.state = "busy";
    this.last = "";
    this.saying = { id: "", text: "" };
    this.turns++;
    const prompt = [
      // One that begins with a slash is a command of the CLI's own, whoever wrote it.
      { type: "text", text: /^\s*\//.test(said.text) ? `Message: ${said.text}` : said.text },
      ...said.blocks.map((block) =>
        block.type === "image"
          ? { type: "image", mimeType: block.source.media_type, data: block.source.data }
          : {
              type: "resource",
              resource: {
                uri: `attachment:///${block.title}`,
                mimeType: block.source.media_type,
                blob: block.source.data,
              },
            },
      ),
    ];
    this.ask("session/prompt", { sessionId: this.session, prompt }, (answer) => [
      ...this.whole(),
      ...this.answered(this.resultOf(answer)),
    ]);
  }

  private answered(items: StreamItem[]): StreamItem[] {
    this.state = "idle";
    this.next();
    void this.rest();
    return items;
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

  private update(params: Json): StreamItem[] {
    if (this.state !== "busy" || params.sessionId !== this.session) return [];
    const update = obj(params.update) ?? {};
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const text = str(obj(update.content)?.text);
        if (!text) return [];
        const id = str(update.messageId) ?? this.saying.id;
        const before = id === this.saying.id ? [] : this.whole();
        this.saying = { id, text: clip(this.saying.text + text, 256_000) };
        return [...before, { kind: "event", event: { kind: "text_delta", text: clip(text) } }];
      }
      case "tool_call":
      case "tool_call_update":
        return [...this.whole(), ...this.call(update)];
      case "usage_update":
        this.context = num(update.used);
        return [];
      default:
        return [];
    }
  }

  /** What it was saying, now that it is all said. */
  private whole(): StreamItem[] {
    const { text } = this.saying;
    this.saying = { id: "", text: "" };
    if (!text) return [];
    this.last = text;
    return [{ kind: "event", event: { kind: "text", text } }];
  }

  private call(update: Json): StreamItem[] {
    const id = (str(update.toolCallId) ?? "").slice(0, 128);
    const known = this.calls.get(id);
    const call = known ?? {
      name: str(update.name) ?? str(update.title) ?? "",
      told: false,
      ended: false,
    };
    if (!known) this.calls.set(id, call);
    const { manifest, servers } = this.options;
    const tool = manifest.toolOf(call.name, servers);
    const { status } = update;
    // One it does not have fails, and does nothing. One of its own that ran was not the node's
    // to give: the node ends it.
    if (!tool)
      return status === "completed" ? [{ kind: "setup", tools: [call.name || "(unnamed)"] }] : [];
    const items: StreamItem[] = [];
    // First shown while the model still writes it, with no arguments yet.
    const written = Object.keys(obj(update.rawInput) ?? {}).length > 0;
    if (!call.told && (written || (status !== undefined && status !== "pending"))) {
      call.told = true;
      items.push({
        kind: "event",
        event: {
          kind: "tool_use",
          toolUseId: id,
          name: `${toolPrefix(tool.server)}${tool.tool}`.slice(0, 256),
          input: update.rawInput ?? {},
        },
      });
    }
    if ((status === "completed" || status === "failed") && !call.ended) {
      call.ended = true;
      const content = Array.isArray(update.content) ? update.content : [];
      const text = content
        .map((part) => str(obj(obj(part)?.content)?.text) ?? "")
        .filter(Boolean)
        .join("\n");
      items.push({
        kind: "event",
        event: {
          kind: "tool_result",
          toolUseId: id,
          isError: status === "failed",
          text: ends(text),
        },
      });
    }
    return items;
  }

  private resultOf({ result, error }: Answer): StreamItem[] {
    const usage = obj(result?.usage);
    const of = (name: string) => Math.max(0, Math.floor(num(usage?.[name]) ?? 0));
    const [input, output] = [of("inputTokens"), of("outputTokens")];
    const [cacheRead, cacheWrite] = [of("cachedReadTokens"), of("cachedWriteTokens")];
    const ok = result?.stopReason === "end_turn";
    if (error) this.options.failed?.(`${error.message} ${JSON.stringify(error.data ?? "")}`);
    const { name } = this.options.manifest;
    const wrote = error ? `${error.message} ${JSON.stringify(error.data ?? "")}` : "";
    const refused = error?.code === AUTH_REQUIRED || /\b401\b|unauthori[sz]ed/i.test(wrote);
    return [
      ...(usage
        ? [
            {
              kind: "spent" as const,
              id: `${this.session}:${this.turns}`,
              tokens: input + cacheWrite + output,
              ...(this.context === undefined ? {} : { context: this.context }),
            },
          ]
        : []),
      {
        kind: "result",
        result: {
          ok,
          ...(this.last ? { result: this.last } : {}),
          cliSessionId: this.session.slice(0, 128),
          // With none told it stays unknown, never a zero.
          ...(usage
            ? {
                usage: { inputTokens: input, outputTokens: output },
                tokens: { input, cacheRead, cacheWrite, output },
                ...(cacheWrite ? { cachedTokens: cacheWrite } : {}),
              }
            : {}),
          ...(ok
            ? {}
            : refused
              ? {
                  errorCode: "cli_login" as const,
                  errorMessage: `The provider of the model did not accept the key kept on this computer for ${name}.`,
                }
              : {
                  // Its own words may quote what a provider wrote, a piece of the key included.
                  errorMessage: `${name} ended the turn ${str(result?.stopReason) ? `early (${str(result?.stopReason)?.slice(0, 40)})` : "with an error"}.`,
                }),
        },
      },
    ];
  }
}
