import { DEVPIT_MCP_NAME } from "@devpit/protocol";
import { z } from "zod";
import { lines } from "../cli-output.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { OfferedTool } from "../mcp/server.ts";
import { type SourceChoice, settingSources } from "../sessions/sources.ts";
import { linesFromEnd } from "../sessions/transcript.ts";
import { killRun } from "./commands.ts";

/** The most conversations remembered; the oldest go first. */
const KEPT = 256;
/** Telling a long conversation's summary takes the model a while. */
const COMPACT_MS = 5 * 60_000;
/** How long one asked to end has before it is made to: a turn may wait for it. */
const ENDS_MS = 5_000;
const stored = z.record(z.string(), z.string());

const shape = z.object({
  type: z.literal("api-request-shape"),
  shape: z.object({ tools: z.array(z.unknown()) }),
});
/** One of an MCP server's: the model's own have no schema. */
const keptTool = z.object({
  name: z.string(),
  description: z.string().optional(),
  input_schema: z.record(z.string(), z.unknown()),
});

/** What the model was given at a call, as the CLI writes it down. */
const spent = z.object({
  type: z.literal("assistant"),
  isSidechain: z.literal(false).optional(),
  message: z.object({
    usage: z.object({
      input_tokens: z.number(),
      cache_read_input_tokens: z.number().default(0),
      cache_creation_input_tokens: z.number().default(0),
    }),
  }),
});
/** A long conversation that could not be compacted is left alone this long. */
const TRY_AGAIN_MS = 60 * 60_000;

/** A value as text, the same however its fields are ordered. */
const told = (value: unknown): string =>
  JSON.stringify(value, (_, held) =>
    held && typeof held === "object" && !Array.isArray(held)
      ? Object.fromEntries(Object.entries(held).sort(([a], [b]) => (a < b ? -1 : 1)))
      : held,
  );
const form = (description: string | undefined, schema: unknown) => told([description, schema]);

const fields = (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * Whether what was right for the schema `before` still is for `now`: fields it may leave out
 * and values it may take can be new, and words may differ. In doubt it is not.
 */
export function stillTakes(before: unknown, now: unknown): boolean {
  const [a, b] = [fields(before), fields(now)];
  if (!a || !b) return told(before) === told(now);
  const { description: _a, properties: hadFields, required: had, enum: hadValues, ...restA } = a;
  const { description: _b, properties: hasFields, required: has, enum: hasValues, ...restB } = b;
  const inside = (one: Record<string, unknown>) => {
    const { items, ...rest } = one;
    return [items, told(rest)] as const;
  };
  const [itemsA, plainA] = inside(restA);
  const [itemsB, plainB] = inside(restB);
  const [old, given] = [fields(hadFields) ?? {}, fields(hasFields) ?? {}];
  return (
    plainA === plainB &&
    stillTakesAll(itemsA, itemsB) &&
    (hasValues === undefined ||
      (hadValues !== undefined &&
        list(hadValues).every((value) => list(hasValues).some((v) => told(v) === told(value))))) &&
    list(has).every((name) => list(had).includes(name)) &&
    Object.entries(old).every(([name, schema]) => name in given && stillTakes(schema, given[name]))
  );
}
const stillTakesAll = (a: unknown, b: unknown) =>
  a === undefined || b === undefined ? a === b : stillTakes(a, b);

type KeptTool = { form: string; schema: unknown };

/**
 * The devpit tools Claude Code holds a conversation to, by name: it keeps each
 * as it was when first sent, until the conversation is compacted, and writes
 * what it sends in the transcript (2.1.353; not documented). None when it
 * wrote nothing down, or was compacted since.
 */
async function toolsKept(transcript: string): Promise<Map<string, KeptTool>> {
  const prefix = `mcp__${DEVPIT_MCP_NAME}__`;
  for await (const line of linesFromEnd(transcript)) {
    const boundary = line.includes('"compact_boundary"');
    if (!boundary && !(line.includes('"api-request-shape"') && line.includes(prefix))) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const { type, subtype } = (entry ?? {}) as Record<string, unknown>;
    if (type === "system" && subtype === "compact_boundary") break;
    const tools = (shape.safeParse(entry).data?.shape.tools ?? []).flatMap((tool) => {
      const read = keptTool.safeParse(tool).data;
      return read?.name.startsWith(prefix) ? [read] : [];
    });
    if (tools.length)
      return new Map(
        tools.map((t) => [
          t.name.slice(prefix.length),
          { form: form(t.description, t.input_schema), schema: t.input_schema },
        ]),
      );
  }
  return new Map();
}

/** The tokens the conversation's last call held; `compacted` when it was compacted since. */
async function held(transcript: string): Promise<number | "compacted"> {
  for await (const line of linesFromEnd(transcript)) {
    const boundary = line.includes('"compact_boundary"');
    if (!boundary && !line.includes('"input_tokens"')) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const { type, subtype } = (entry ?? {}) as Record<string, unknown>;
    if (type === "system" && subtype === "compact_boundary") return "compacted";
    const usage = spent.safeParse(entry).data?.message.usage;
    // A call that failed is written down with none.
    const tokens =
      (usage?.input_tokens ?? 0) +
      (usage?.cache_read_input_tokens ?? 0) +
      (usage?.cache_creation_input_tokens ?? 0);
    if (tokens) return tokens;
  }
  return 0;
}

/** Whether a conversation was compacted and had no call since: what it was told may be gone. */
export const justCompacted = async (transcript: string): Promise<boolean> =>
  (await held(transcript).catch(() => 0)) === "compacted";

/**
 * Has a conversation that goes on use the devpit tools as they are now. After
 * the node is updated, Claude Code would go on with the fields and the words
 * they had when it began. Compacting it, as the CLI does by itself to a long
 * one, makes it take them again: it keeps its id and a summary of what was said.
 * One that holds more than `limit` is compacted too, long before the CLI would:
 * each call reads all of it again, and answers later for it.
 */
export class ToolRefresh {
  private readonly log: Logger;
  /** Long conversations that could not be compacted, and when. */
  private readonly failed = new Map<string, number>();

  constructor(
    /** Which tools each conversation was last compacted for: never twice for the same. */
    private readonly path: string,
    logger?: Logger,
  ) {
    this.log = logger ?? silentLogger;
  }

  /**
   * Whether the conversation was compacted. It goes on as it is when that fails. `tried` is
   * told why, and how long it took, whenever it was tried.
   */
  async renew(input: {
    tried?: (why: "tools" | "long", ms: number) => void;
    conversation: string;
    transcript: string;
    offered: OfferedTool[];
    /**
     * Somebody waits: a change that leaves the old calls right is not taken now, but once
     * nobody does or the conversation is compacted for its length.
     */
    waited?: boolean;
    /** Whether it was stopped on purpose, which is no failure to compact. */
    stopped?: () => boolean;
    /** The most tokens it may go on with; any number when there is none. */
    limit?: number | undefined;
    bin: string;
    sources: SourceChoice;
    /** A file of settings that outrank those `sources` load. */
    settings?: string | undefined;
    model?: string | undefined;
    spawn: (cmd: string[]) => Promise<Bun.Subprocess<"pipe", "pipe", "pipe">>;
  }): Promise<boolean> {
    const { conversation, offered } = input;
    const kept = await toolsKept(input.transcript).catch(() => new Map<string, KeptTool>());
    const changed = offered.filter(({ name, description, inputSchema }) => {
      const before = kept.get(name);
      if (before === undefined || before.form === form(description, inputSchema)) return false;
      return !input.waited || !stillTakes(before.schema, inputSchema);
    });
    if (!changed.length) return this.shorten(input);
    const now = new Bun.CryptoHasher("sha256").update(told(offered)).digest("hex");
    if ((await this.read())[conversation] === now) return this.shorten(input);
    this.log.info("a conversation's tools changed: compacting it, so that it takes them", {
      conversation,
      tools: changed.map((t) => t.name).join(" "),
    });
    if (!(await this.timed("tools", input))) {
      if (input.stopped?.()) return false;
      this.log.warn("a conversation could not be compacted: it goes on with the tools it had", {
        conversation,
      });
      return false;
    }
    // Read again: another may have been compacted meanwhile.
    const done = await this.read();
    delete done[conversation];
    done[conversation] = now;
    const last = Object.fromEntries(Object.entries(done).slice(-KEPT));
    await writePrivateFile(this.path, `${JSON.stringify(last)}\n`).catch((error: Error) =>
      this.log.warn("could not write down a conversation's tools", { error: error.message }),
    );
    return true;
  }

  /** Compacts a conversation that holds more than it may. */
  private async shorten(input: Parameters<ToolRefresh["renew"]>[0]): Promise<boolean> {
    const { conversation, transcript, limit } = input;
    if (limit === undefined) return false;
    if (Date.now() - (this.failed.get(conversation) ?? 0) < TRY_AGAIN_MS) return false;
    const tokens = await held(transcript).catch(() => 0);
    if (tokens === "compacted" || tokens <= limit) return false;
    this.log.info("a conversation is long: compacting it", { conversation, tokens, limit });
    if (await this.timed("long", input)) {
      this.failed.delete(conversation);
      return true;
    }
    if (input.stopped?.()) return false;
    this.failed.set(conversation, Date.now());
    this.log.warn("a long conversation could not be compacted: it goes on as it is", {
      conversation,
    });
    return false;
  }

  private async timed(why: "tools" | "long", input: Parameters<ToolRefresh["renew"]>[0]) {
    const from = performance.now();
    const compacted = await compact(input);
    input.tried?.(why, performance.now() - from);
    return compacted;
  }

  private async read(): Promise<Record<string, string>> {
    const read = stored.safeParse(await readJson(this.path).catch(() => undefined));
    return read.success ? read.data : {};
  }
}

/** Has the CLI compact a conversation, which keeps its id; false when it did not. */
export async function compact({
  conversation,
  bin,
  sources,
  settings,
  model,
  spawn,
}: {
  conversation: string;
  bin: string;
  sources: SourceChoice;
  settings?: string | undefined;
  model?: string | undefined;
  spawn: (cmd: string[]) => Promise<Bun.Subprocess<"pipe", "pipe", "pipe">>;
}): Promise<boolean> {
  const proc = await spawn([
    bin,
    "-p",
    "/compact",
    "--resume",
    conversation,
    "--output-format",
    "stream-json",
    "--verbose",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--strict-mcp-config",
    "--setting-sources",
    settingSources(sources),
    ...(settings ? ["--settings", settings] : []),
    // It has nothing to do but tell what was said.
    "--tools",
    "",
    ...(model ? ["--model", model] : []),
  ]);
  let late = setTimeout(() => {
    killRun(proc);
    late = setTimeout(() => killRun(proc, "SIGKILL"), ENDS_MS);
  }, COMPACT_MS);
  const over = new AbortController();
  proc.exited.then(() => setTimeout(() => over.abort(), 500));
  let compacted = false;
  try {
    await proc.stdin.end();
    void new Response(proc.stderr).body?.pipeTo(new WritableStream()).catch(() => {});
    for await (const line of lines(proc.stdout, over.signal))
      if (/"subtype":\s*"compact_boundary"/.test(line)) compacted = true;
    return (await proc.exited) === 0 && compacted;
  } catch {
    return false;
  } finally {
    clearTimeout(late);
  }
}
