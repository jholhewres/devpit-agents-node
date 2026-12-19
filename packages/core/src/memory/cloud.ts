import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  type CloudMemoryTool,
  DEVPIT_MCP_NAME,
  MEMORY_SAVE_KEPT_HOURS,
  MEMORY_SAVES_KEPT,
  type MemoryCaller,
} from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { maskTold } from "../mask.ts";
import {
  errorOutcome,
  type Forward,
  type ProcessIdentity,
  type ToolOutcome,
  textOutcome,
} from "../mcp/server.ts";

const OWN = `mcp__${DEVPIT_MCP_NAME}__`;
/** Of devpit's own tools, those that give what came from outside: a NanoBot's result. */
const OUTSIDE_OWN = new Set(["nanobot_result"]);
/** A command that fetches from the network: what it prints was written by others. */
const FETCHES = /\b(?:curl|wget|lynx|w3m|links|httpie|xh|aria2c)\b|\bhttps?:\/\/|\bgh\s+api\b/i;

/**
 * Whether a tool a CLI called may have read the web, mail, a connection or a
 * NanoBot's result: what a conversation concludes after it is no longer only
 * the operator's and its agents' word.
 */
export function readsOutside(name: string, input: unknown): boolean {
  if (name.startsWith(OWN)) return OUTSIDE_OWN.has(name.slice(OWN.length));
  // Another server's: the operator's own, or a connection to an outside service.
  if (name.startsWith("mcp__")) return true;
  if (name === "WebFetch" || name === "WebSearch") return true;
  if (name === "Bash" || name === "BashOutput") {
    const command = (input as { command?: unknown } | null)?.command;
    return typeof command === "string" && FETCHES.test(command);
  }
  return false;
}

/** Of a conversation's file, nothing past this is read: a longer one may have read anything. */
const MAX_READ = 64 * 1024 * 1024;
const PIECE = 256 * 1024;

/**
 * What the CLI conversations in their files read, each file read once, from
 * where it was left: only `true` and `false` are known, `undefined` is not.
 */
export class Readings {
  private readonly seen = new Map<string, { ino: number; at: number; outside: boolean }>();

  /** Whether the conversation kept in `path` read from outside; undefined when it cannot be told. */
  async outside(path: string): Promise<boolean | undefined> {
    try {
      const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
      const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_READ) return undefined;
        const before = this.seen.get(path);
        // Another file in its place, or one that shrank, is read from its start.
        const known =
          before && before.ino === info.ino && before.at <= info.size
            ? before
            : { ino: info.ino, at: 0, outside: false };
        if (known.outside) return true;
        let rest = "";
        let at = known.at;
        let outside = false;
        while (at < info.size && !outside) {
          const piece = Buffer.alloc(Math.min(PIECE, info.size - at));
          const { bytesRead } = await file.read(piece, 0, piece.length, at);
          if (!bytesRead) break;
          at += bytesRead;
          const lines = (rest + piece.subarray(0, bytesRead).toString("utf8")).split("\n");
          rest = lines.pop() ?? "";
          outside = lines.some(lineReadsOutside);
        }
        // A line still being written is read again with what follows it.
        const done = outside ? at : at - Buffer.byteLength(rest);
        this.seen.set(path, { ino: info.ino, at: done, outside });
        if (this.seen.size > 256) this.seen.delete(this.seen.keys().next().value ?? "");
        return outside;
      } finally {
        await file.close();
      }
    } catch {
      return undefined;
    }
  }
}

function lineReadsOutside(line: string): boolean {
  // What a NanoBot brought comes in the message itself, marked so; quoted by another, it marks too much.
  if (/devpit:nanobot\\*"/.test(line)) return true;
  if (!line.includes('"tool_use"')) return false;
  try {
    const value = JSON.parse(line) as { type?: unknown; message?: { content?: unknown } };
    if (value.type !== "assistant" || !Array.isArray(value.message?.content)) return false;
    return value.message.content.some(
      (part: { type?: unknown; name?: unknown; input?: unknown }) =>
        part?.type === "tool_use" &&
        typeof part.name === "string" &&
        readsOutside(part.name, part.input),
    );
  } catch {
    // A line it cannot read may have said anything.
    return true;
  }
}

/** Whether a text a process asks to keep may hold a secret: a memory is no place for one. */
export function holdsSecret(args: Record<string, unknown>): boolean {
  const texts = [
    args.content,
    args.title,
    args.quote,
    ...(Array.isArray(args.keywords) ? args.keywords : []),
  ];
  return texts.some((text) => typeof text === "string" && maskTold(text, "whole") === undefined);
}

const waiting = z.object({
  id: z.string().min(1).max(64),
  at: z.number().int(),
  accountId: z.string().max(64),
  process: z.object({
    category: z.enum(["assistant", "technical", "normal", "session"]),
    agentId: z.string().max(64).optional(),
    sessionId: z.string().max(64).optional(),
    taskId: z.string().max(64).optional(),
    turnId: z.string().max(64).optional(),
  }),
  args: z.record(z.string(), z.unknown()),
  memory: z.object({ outside: z.boolean().optional(), project: z.boolean().optional() }).optional(),
});
type Waiting = z.infer<typeof waiting>;

export type CloudMemoryOptions = {
  /** Whether the cloud keeps the memory, as it last said; one that does not keeps none anywhere. */
  on: () => boolean;
  /** Whether the cloud can be reached now. */
  online: () => boolean;
  /** The account the node is paired with: saves of another are not sent. */
  accountId: () => string;
  forward: Forward;
  /** Where saves that wait for the cloud are kept (0600). */
  path: string;
  logger?: Logger;
  now?: () => number;
};

/** What the node knows of a caller, asked of whoever runs it. */
export type Marker = (identity: ProcessIdentity) => Promise<MemoryCaller | undefined>;

const KEPT_MS = MEMORY_SAVE_KEPT_HOURS * 3_600_000;
const SENT_MS = 30_000;

/**
 * The agents' memory, kept by the cloud (its ADR-0015): the node forwards the
 * `memory_*` tools with what only it knows of the caller, refuses a secret,
 * and keeps a save while the cloud cannot be reached.
 */
export class CloudMemory {
  private readonly markers: Marker[] = [];
  private readonly log: Logger;
  private waits: Promise<Waiting[]> | undefined;
  private writes: Promise<unknown> = Promise.resolve();
  private sending = false;

  constructor(private readonly options: CloudMemoryOptions) {
    this.log = options.logger ?? silentLogger;
  }

  get on(): boolean {
    return this.options.on();
  }

  /** Adds who can say what a process read: a turn's runner, a session's. */
  marking(marker: Marker): void {
    this.markers.push(marker);
  }

  /** What the node knows of a caller; nothing known is nothing said. */
  async marks(identity: ProcessIdentity): Promise<MemoryCaller | undefined> {
    for (const marker of this.markers) {
      const known = await marker(identity).catch(() => undefined);
      if (known) return known;
    }
    return undefined;
  }

  /** Answers a `memory_*` call: forwarded, refused, or kept to be sent. */
  async call(
    call: { identity: ProcessIdentity; tool: CloudMemoryTool; args: Record<string, unknown> },
    timeoutMs: number,
  ): Promise<ToolOutcome> {
    const { identity, tool, args } = call;
    // A NanoBot's run reads outside content with nobody watching: it keeps no memory.
    if (identity.category === "nanobot")
      return errorOutcome(
        "A NanoBot's run keeps no memory: put what matters in its answer.",
        "not_allowed",
      );
    if ((tool === "memory_save" || tool === "memory_update") && holdsSecret(args))
      return errorOutcome(
        "This may hold a secret (a key, a token or a password): a memory is no place for one. Keep the secret where it is and save only where it is kept.",
        "secret",
      );
    // A cloud that said it keeps no memory is one from before 1.2: the node keeps none either.
    if (this.options.online() && !this.on)
      return errorOutcome(
        `This devpit Agents does not keep the agents' memory yet, so ${tool} cannot run: it needs an update. Nothing was saved or looked up.`,
        "unavailable",
      );
    const memory = await this.marks(identity);
    const id = `m${crypto.randomUUID().replaceAll("-", "")}`;
    const send = () =>
      this.options.forward({ identity, tool, args, id, ...(memory ? { memory } : {}) }, timeoutMs);
    if (tool !== "memory_save") {
      if (!this.options.online())
        return errorOutcome(
          `devpit Agents is not reachable right now, so ${tool} cannot run; it did not say there is nothing: try again shortly.`,
          "unavailable",
        );
      return send();
    }
    const answer = this.options.online() ? await send() : undefined;
    // One the cloud may not have had is sent again with the same id: it keeps it once.
    if (answer && answer.error?.code !== "offline" && answer.error?.code !== "timeout")
      return answer;
    const kept = await this.keep({
      id,
      at: (this.options.now ?? Date.now)(),
      accountId: this.options.accountId(),
      process: {
        category: identity.category,
        ...(identity.agentId ? { agentId: identity.agentId } : {}),
        ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
        ...(identity.taskId ? { taskId: identity.taskId } : {}),
        ...(identity.turnId ? { turnId: identity.turnId } : {}),
      },
      args,
      ...(memory ? { memory } : {}),
    });
    return kept
      ? textOutcome(
          "devpit Agents is not reachable right now: this memory waits on the node and is saved once it is back, within a day. Do not save it again.",
        )
      : errorOutcome(
          "devpit Agents is not reachable right now and as many memories wait as may: this one was not saved. Try again later.",
          "unavailable",
        );
  }

  private read(): Promise<Waiting[]> {
    this.waits ??= readJson(this.options.path)
      .then((data) => {
        const parsed = z.array(waiting).safeParse(data ?? []);
        if (!parsed.success) this.log.warn("saves that waited for the cloud could not be read");
        return parsed.success ? parsed.data : [];
      })
      .catch((error: Error) => {
        this.log.warn("saves that waited for the cloud could not be read", {
          error: error.message,
        });
        return [];
      });
    return this.waits;
  }

  private write(all: Waiting[]): Promise<void> {
    const done = this.writes.then(() =>
      writePrivateFile(this.options.path, `${JSON.stringify(all)}\n`),
    );
    this.writes = done.catch((error: Error) =>
      this.log.warn("could not keep the saves that wait for the cloud", { error: error.message }),
    );
    return this.writes as Promise<void>;
  }

  /** Those that are still to be sent: of this account and young enough for the cloud. */
  private fresh(all: Waiting[]): Waiting[] {
    const now = (this.options.now ?? Date.now)();
    const accountId = this.options.accountId();
    return all.filter((one) => one.accountId === accountId && now - one.at < KEPT_MS);
  }

  private async keep(save: Waiting): Promise<boolean> {
    const all = this.fresh(await this.read());
    if (all.length >= MEMORY_SAVES_KEPT) {
      this.log.warn("as many memories wait for the cloud as may: one was not kept");
      return false;
    }
    all.push(save);
    this.waits = Promise.resolve(all);
    await this.write(all);
    this.log.info("a memory waits for the cloud", { category: save.process.category });
    return true;
  }

  /** How many saves wait to be sent. */
  async waiting(): Promise<number> {
    return this.fresh(await this.read()).length;
  }

  /** Sends what waited, oldest first, once the cloud is back and keeps the memory. */
  async flush(): Promise<void> {
    if (this.sending || !this.on) return;
    this.sending = true;
    try {
      const before = await this.read();
      let all = this.fresh(before);
      const dropped = before.length - all.length;
      if (dropped)
        this.log.warn("dropped memories that waited too long or were another account's", {
          count: dropped,
        });
      while (all.length && this.options.online() && this.on) {
        const [next, ...rest] = all as [Waiting, ...Waiting[]];
        const answer = await this.options.forward(
          {
            identity: { ...next.process, accountId: next.accountId },
            tool: "memory_save",
            args: next.args,
            id: next.id,
            ...(next.memory ? { memory: next.memory } : {}),
          },
          SENT_MS,
        );
        const code = answer.error?.code;
        if (code === "offline" || code === "timeout") break;
        if (!answer.ok)
          this.log.warn("the cloud refused a memory that waited", { code: code ?? "unknown" });
        all = rest;
      }
      this.waits = Promise.resolve(all);
      if (all.length !== before.length) await this.write(all);
    } finally {
      this.sending = false;
    }
  }
}
