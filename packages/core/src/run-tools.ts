import { randomBytes } from "node:crypto";
import type { NanobotDone, NanobotLimits, NanobotStart } from "@devpit/protocol";
import { toolPrefix } from "./claude/servers.ts";
import type { Logger } from "./logger.ts";
import { McpConfigError } from "./mcp/config.ts";
import { type ConnectionAnswer, ConnectionRelay, goesAnywhere } from "./mcp/connections.ts";
import { markData } from "./mcp/data.ts";
import { bearerOf, rpcError, rpcRequest, rpcResult, rpcWelcome } from "./mcp/rpc.ts";
import type { McpServer } from "./mcp/server.ts";
import { withoutEnd } from "./web/address.ts";
import { Asked, Given, plain, sameAddress, textsIn } from "./web/links.ts";
import { openPage, type Page, PageError, type PageOptions } from "./web/page.ts";

/** The one MCP server a run has: the node, with the tools its order brings. */
export const RUN_SERVER = "run";
/** The CLI's own search, the only tool of its own a run may have. */
export const CLI_SEARCH = "WebSearch";
/** What the cloud is told of a search and of a page opened, whatever the CLI calls them. */
const SEARCHED = "web_search";
const OPENED = "web_open";
/**
 * How long a call waits for the CLI's own line of it: a page's, when what it
 * opens is not yet known, and a search's, for what was spent before it.
 */
const TOLD_MS = 1000;

/**
 * Of one answer, a page's or a service's. Claude Code writes a longer one than
 * 50,000 to disk (measured with 2.1.346), and the model has no tool to read it there.
 */
const ANSWER_TEXT = 40_000;
/** Refusals of one run that are logged: it may go on asking. */
const MAX_LOGGED = 10;
const MAX_ABOUT = 4000;
/** Pages of one run read at once; the others wait. */
const PAGES_AT_ONCE = 3;
/** A run that calls on in this many of its messages after a limit will not answer. */
const ROUNDS_PAST = 4;
const NO_MORE =
  "Not done: this run came to its limit. Call nothing more, and answer now with what you have.";

type Limit = NonNullable<NanobotDone["reached"]>[number];
type Answered = { content: unknown[]; isError: boolean };
type Tool = {
  name: string;
  description?: string;
  inputSchema: unknown;
  call: (args: Record<string, unknown>) => Promise<Answered>;
};

/** Why a run cannot have the tools of its order, as the cloud is told it. */
export class RunRefused extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const said = (text: string, isError = false): Answered => ({
  content: [{ type: "text", text }],
  isError,
});

/** A page or a site as an operator writes it, `example.com/news`; not where a mail goes, nor who it goes to. */
const NAMED =
  /(?<![\p{L}\p{N}@.-])(?:[\p{L}\p{N}-]{1,63}\.){1,6}\p{L}{2,24}(?![\p{L}\p{N}._%+-]*@)(?:\/[^\s"<>\\[\]]*)?/gu;
const siteOf = (address: string) => new URL(address).hostname.replace(/^www\./, "");

/** What one run may call, what it called and the addresses it saw. */
export class ToolRun {
  readonly token = randomBytes(32).toString("base64url");
  /** The limits it came to: a call was refused for one, or every call it had was made. */
  readonly reached = new Set<Limit>();
  tools: Tool[] = [];
  private readonly due = new Set<Limit>();
  private readonly roundsPast = new Set<string>();
  private readonly counts = new Map<string, { ok: number; failed: number }>();
  private readonly spent = new Map<string, number>();
  private readonly searches = new Set<string>();
  /** The addresses it was given, each as it was first written: these may be opened. */
  private readonly seen: Given;
  /**
   * Of the sites the job names, those on pages whose address the model put
   * together: it may tell of them, but what it put there could be in them.
   */
  private readonly shown = new Given();
  /** The sites named in what it sent to a service, in any of its calls. */
  private readonly asked = new Asked();
  private readonly closing = new AbortController();
  private readonly lanes: Promise<unknown>[] = Array(PAGES_AT_ONCE).fill(Promise.resolve());
  private readonly sites = new Set<string>();
  /** The pages the CLI's own lines say it opens; and the calls that wait for one. */
  private readonly told = new Set<string>();
  /** The searches whose own line the CLI wrote and the node read, by their ids. */
  private readonly lines = new Set<string>();
  private waiting: (() => void)[] = [];
  private pages = 0;
  private made = 0;
  private logged = 0;
  private round = "";

  constructor(
    private readonly options: {
      web: boolean;
      /** The operator's words: the sites they name may be opened. */
      job: string;
      /** The addresses its order gave it, in its items and answers too. */
      given?: Given;
      limits: NanobotLimits;
      /** It goes on calling after a limit. */
      onStuck: () => void;
      /** Told of what it was refused, never with what it gave. */
      onRefused: (why: string, fields?: Record<string, string>) => void;
    },
  ) {
    this.seen = options.given ?? new Given();
    this.seen.addIn(options.job);
    for (const [written] of options.job.matchAll(NAMED)) {
      const address = `https://${withoutEnd(written)}`;
      if (!URL.canParse(address)) continue;
      this.seen.add(address);
      this.sites.add(siteOf(address));
    }
  }

  get web(): boolean {
    return this.options.web;
  }

  private refused(why: string, fields?: Record<string, string>): void {
    if (this.logged++ < MAX_LOGGED) this.options.onRefused(why, fields);
  }

  get signal(): AbortSignal {
    return this.closing.signal;
  }

  /** Every tool the CLI may say it started with, by the CLI's names. */
  get names(): string[] {
    const mine = this.tools.map((tool) => `${toolPrefix(RUN_SERVER)}${tool.name}`);
    return this.web ? [CLI_SEARCH, ...mine] : mine;
  }

  /** Its time or its tokens are up: from now on no call is made. */
  over(limit: Limit): void {
    this.due.add(limit);
  }

  /** Counts what a message of the model's took; the CLI tells of one more than once. */
  spend(message: string, tokens: number): void {
    this.round = message;
    this.spent.set(message, Math.max(tokens, this.spent.get(message) ?? 0));
    if ([...this.spent.values()].reduce((a, b) => a + b, 0) >= this.options.limits.tokens)
      this.over("tokens");
  }

  /** Counts one more call, or says why it is not made. */
  private take(): string | undefined {
    if (!this.due.size) {
      // It is told how many it has, so after the last it may stop by itself.
      if (++this.made >= this.options.limits.calls) {
        this.due.add("calls");
        this.reached.add("calls");
      }
      return undefined;
    }
    for (const limit of this.due) this.reached.add(limit);
    if (this.roundsPast.add(this.round).size >= ROUNDS_PAST) this.options.onStuck();
    return NO_MORE;
  }

  private count(tool: string, ok: boolean): void {
    const now = this.counts.get(tool) ?? { ok: 0, failed: 0 };
    now[ok ? "ok" : "failed"]++;
    this.counts.set(tool, now);
  }

  /** What was called and how often, as the cloud is told it. */
  get calls(): { tool: string; ok: number; failed: number }[] {
    return [...this.counts].map(([tool, n]) => ({ tool, ...n }));
  }

  /** Whether the CLI may make the search it asks about; a returned text is why not. */
  async maySearch(body: unknown): Promise<string | undefined> {
    const { tool_name, tool_use_id } = Object(body) as Record<string, unknown>;
    if (!this.web || tool_name !== CLI_SEARCH || typeof tool_use_id !== "string") {
      this.refused("a search it may not make");
      return "Not one of this run's tools.";
    }
    // Its question comes another way than its line and may come first: the tokens
    // spent before it are counted once that line is read.
    await this.toldOf(() => this.lines.has(tool_use_id));
    this.lines.delete(tool_use_id);
    const refusal = this.take();
    if (!refusal) this.searches.add(tool_use_id);
    return refusal;
  }

  /**
   * The addresses a search of the CLI's found; never those in its text, which
   * repeats what was searched for. False when it was made without asking the
   * node, or does not say what it found.
   */
  searched(id: string, ok: boolean, found?: string[]): boolean {
    this.lines.delete(id);
    if (!this.searches.delete(id)) return !ok;
    this.count(SEARCHED, ok);
    for (const address of found ?? []) this.seen.add(address);
    return !ok || found !== undefined;
  }

  /** The address the run may tell of, as it was given it; none when it was not. */
  link(address: string): string | undefined {
    return this.seen.get(address) ?? this.shown.get(address);
  }

  /**
   * The CLI says, in its own line, that it calls one of the run's tools or
   * searches. It writes that line before it calls, so what it wrote before, a
   * search's result and the tokens it spent among it, has been taken in by now.
   */
  calling(name: string, input: unknown, id?: string): void {
    if (name === CLI_SEARCH && id) {
      this.lines.add(id);
      this.wake();
      return;
    }
    const { url } = Object(input) as { url?: unknown };
    if (name !== `${toolPrefix(RUN_SERVER)}${OPENED}` || typeof url !== "string") return;
    this.told.add(url);
    this.wake();
  }

  private wake(): void {
    for (const wake of this.waiting.splice(0)) wake();
  }

  /**
   * Waits until the CLI's line of a call has been read, a while at most. The
   * call comes another way and may come in first, before what the CLI wrote
   * ahead of it is known.
   */
  private async toldOf(read: () => boolean): Promise<void> {
    const end = Date.now() + TOLD_MS;
    while (!read() && !this.signal.aborted && Date.now() < end)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, end - Date.now());
        this.waiting.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
  }

  /** Takes note of the addresses in a service's answer, but of none on a site any of its calls named. */
  heard(answer: Answered, args: Record<string, unknown>): void {
    this.asked.add(textsIn(args).join("\n"));
    for (const part of answer.content) {
      const { type, text } = Object(part) as Record<string, unknown>;
      if (type === "text" && typeof text === "string")
        this.seen.addIn(text, (address) => this.asked.names(address));
    }
  }

  private named(address: string): boolean {
    return URL.canParse(address) && plain(address) !== undefined && this.sites.has(siteOf(address));
  }

  async call(name: string, args: Record<string, unknown>): Promise<Answered | undefined> {
    const tool = this.tools.find((each) => each.name === name);
    if (!tool) {
      this.refused("a tool it was not given", { tool: name.replace(/[^\w.-]/g, "?").slice(0, 64) });
      return undefined;
    }
    const refusal = this.take();
    if (refusal) return said(refusal, true);
    const answer = await tool.call(args);
    this.count(name, !answer.isError);
    return answer;
  }

  /**
   * Reads a page for the run, a few at once. Only an address it was given, or
   * one on a site the operator named: in one that the model puts together, what
   * it knows could leave. Claude Code tells it the account's e-mail and the
   * folder it runs in, whatever the node asks of it.
   */
  async open(
    args: Record<string, unknown>,
    read: (address: string, options: PageOptions) => Promise<Page>,
  ): Promise<Answered> {
    const { url } = args;
    if (typeof url !== "string" || !URL.canParse(url))
      return said("Give the page's whole address as `url`.", true);
    // As it was given, not as the model writes it: the slashes at its end could tell something too.
    let given = this.seen.get(url);
    if (!given && !this.named(url)) {
      await this.toldOf(() => this.told.has(url));
      given = this.seen.get(url);
    }
    if (!given && !this.named(url)) {
      this.refused("a page whose address nothing gave it");
      return said(
        "Not opened. These are: what a search found, the links of a page opened from there, and the sites the job names. Search for it and open what is found, written exactly the same.",
        true,
      );
    }
    // What the model put in an address stays on the sites the operator named.
    const mayGo = (to: string) => {
      const original = this.seen.get(to);
      const may = this.named(to) || (original !== undefined && sameAddress(original, to));
      if (!may) this.refused("a redirect off the sites the job names");
      return may;
    };
    const lane = this.pages++ % this.lanes.length;
    const page = (this.lanes[lane] as Promise<unknown>).then(() =>
      read(given ?? new URL(url).href, { signal: this.signal, ...(given ? {} : { mayGo }) }),
    );
    this.lanes[lane] = page.catch(() => {});
    try {
      const found = await page;
      const addresses = [found.url, ...found.links.map((link) => link.url)];
      if (given) {
        for (const address of addresses) this.seen.add(address);
        this.seen.addIn(`${found.title} ${found.text}`);
      } else for (const address of addresses) if (this.named(address)) this.shown.add(address);
      return said(markData(pageText(found).slice(0, ANSWER_TEXT), "web:page"));
    } catch (error) {
      if (error instanceof PageError && error.closed)
        this.refused("a page at an address that is not open to the web");
      return said(error instanceof PageError ? error.message : "The page could not be read.", true);
    }
  }

  close(): void {
    this.closing.abort();
    this.wake();
  }
}

const pageText = ({ url, title, published, text, links, cut }: Page) =>
  [
    `Address: ${url}`,
    `Title: ${title || "(none)"}`,
    `Published: ${published ?? "(the page does not say)"}`,
    "",
    text,
    ...(cut ? ["[cut: the page goes on]"] : []),
    ...(links.length ? ["", "Links:", ...links.map((link) => `- ${link.text}: ${link.url}`)] : []),
  ].join("\n");

/**
 * The tools of NanoBots' runs (docs/protocol.md, Tools of a run). Each run has a
 * token of its own, good while it runs, and reaches with it what its order
 * brought and nothing else. Pages are opened here, and a service's tools are
 * called through a relay of their own that never asks for an approval: a run
 * only reads.
 */
export class RunTools {
  private readonly runs = new Map<string, ToolRun>();
  private readonly relay: ConnectionRelay;

  constructor(
    private readonly options: {
      mcp: McpServer;
      /** The cloud this node is paired with: the only place services may be. */
      cloud: string;
      version: string;
      logger: Logger;
      fetch?: typeof fetch;
      timeoutMs?: number;
      /** The address the internet sees this node at, when the cloud says it. */
      outside?: () => string | undefined;
      /** Reads a page (tests). */
      openPage?: typeof openPage;
    },
  ) {
    const { cloud, version, logger, fetch, timeoutMs } = options;
    this.relay = new ConnectionRelay({
      cloud,
      version,
      logger,
      textMax: ANSWER_TEXT,
      permit: async () => ({ ok: false, message: "Not done: a NanoBot only reads." }),
      ...(fetch ? { fetch } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    options.mcp.onRun((req, path) => this.answer(req, path));
  }

  /** Where the CLI asks before each search, and where it finds the run's tools. */
  urls(): { search: string; mcp: string } {
    return { search: this.options.mcp.runUrl("search"), mcp: this.options.mcp.runUrl("mcp") };
  }

  /** Opens to `run` the tools its order brings; they are there once this settles. */
  async open(run: ToolRun, order: NanobotStart): Promise<void> {
    // Stopped before it began: its token is never good.
    if (run.signal.aborted) throw new RunRefused("cancelled", "The run was stopped.");
    this.runs.set(run.token, run);
    run.signal.addEventListener("abort", () => {
      this.runs.delete(run.token);
      this.relay.close(run.token);
    });
    if (run.web)
      run.tools = [
        {
          name: OPENED,
          description:
            "Opens one page of the web and gives its text, the day it says it was published and where its links go. It opens no file, nothing behind a login and no address that is not on the public web.",
          inputSchema: {
            type: "object",
            properties: { url: { type: "string", description: "The page's whole address" } },
            required: ["url"],
            additionalProperties: false,
          },
          call: (args) =>
            run.open(args, (url, options) => {
              const outside = this.options.outside?.();
              const read = this.options.openPage ?? openPage;
              return read(url, outside ? { ...options, outside } : options);
            }),
        },
      ];
    const { services } = order.tools ?? {};
    if (services) run.tools = await this.serviceTools(run, order.nanobot.id, services);
  }

  private async serviceTools(
    run: ToolRun,
    agentId: string,
    services: NonNullable<NonNullable<NanobotStart["tools"]>["services"]>,
  ): Promise<Tool[]> {
    const { tools: wanted, ...server } = services;
    try {
      this.relay.open(run.token, [server]);
    } catch (error) {
      if (error instanceof McpConfigError) throw new RunRefused(error.code, error.message);
      throw error;
    }
    const ask = (method: string, params: Record<string, unknown>) =>
      this.relay.answer(run.token, server.name, { agentId }, method, params);
    const listed = await ask("tools/list", {});
    if ("error" in listed)
      throw new RunRefused("service_unreachable", "The services' tools could not be listed.");
    const all = listed.result.tools as {
      name: string;
      description?: string;
      inputSchema: unknown;
      annotations: { readOnlyHint: boolean };
    }[];
    const open = all.filter(
      (each) => wanted.includes(each.name) && each.annotations.readOnlyHint && !goesAnywhere(each),
    );
    const names = open.map((each) => each.name);
    const left = wanted.filter((name) => !names.includes(name));
    if (left.length)
      this.options.logger.warn(
        "left out tools of a nanobot that do not only read, go to any address, or are not there",
        {
          nanobotId: agentId,
          tools: left.join(","),
        },
      );
    if (!open.length)
      throw new RunRefused("no_tools", "None of the order's tools is there and only reads.");
    return open.map(({ name, description, inputSchema }) => ({
      name,
      ...(description ? { description: description.slice(0, MAX_ABOUT) } : {}),
      inputSchema,
      call: async (args) => {
        const answer = answered(await ask("tools/call", { name, arguments: args }));
        run.heard(answer, args);
        return answer;
      },
    }));
  }

  /** Answers a run's CLI: its search's question at `search`, its MCP server at `mcp`. */
  private async answer(req: Request, path: string): Promise<Response> {
    const run = this.runs.get(bearerOf(req));
    if (!run) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
    if (path !== "mcp" && path !== "search") return new Response("not found", { status: 404 });
    const body: unknown = await req.json().catch(() => undefined);
    // Its body may come long after its headers: the run may have ended.
    if (!this.runs.has(run.token)) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (path === "search") {
      const refusal = await run.maySearch(body);
      return Response.json(
        refusal
          ? {
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "deny",
                permissionDecisionReason: refusal,
              },
            }
          : {},
      );
    }
    const parsed = rpcRequest.safeParse(body);
    if (!parsed.success)
      return Response.json(rpcError(null, -32600, "Invalid request"), { status: 400 });
    const { id, method, params = {} } = parsed.data;
    if (id === undefined) return new Response(null, { status: 202 });
    switch (method) {
      case "initialize": {
        const { version } = this.options;
        return Response.json(
          rpcResult(id, rpcWelcome(params, { name: RUN_SERVER, title: "This run", version })),
        );
      }
      case "ping":
        return Response.json(rpcResult(id, {}));
      case "tools/list":
        return Response.json(
          rpcResult(id, {
            tools: run.tools.map(({ name, description, inputSchema }) => ({
              name,
              ...(description ? { description } : {}),
              inputSchema,
              annotations: { readOnlyHint: true },
            })),
          }),
        );
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = Object(params.arguments ?? {}) as Record<string, unknown>;
        const answer = await run.call(name, args);
        return Response.json(
          answer ? rpcResult(id, answer) : rpcError(id, -32602, "Not one of this run's tools."),
        );
      }
      default:
        return Response.json(rpcError(id, -32601, "Method not found"));
    }
  }
}

const answered = (answer: ConnectionAnswer): Answered =>
  "error" in answer
    ? said(answer.error.message, true)
    : {
        content: answer.result.content as unknown[],
        isError: answer.result.isError === true,
      };
