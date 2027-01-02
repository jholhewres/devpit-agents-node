import { constants } from "node:fs";
import { type FileHandle, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { cliToken } from "@devpit/protocol";
import type { Counted, Engine, StreamItem } from "./engine.ts";
import { privateDir } from "./files.ts";
import type { HiddenValues } from "./hide-values.ts";
import { type Logger, silentLogger } from "./logger.ts";

/** The version of a line's shape (docs/usage-log.md). */
const FORMAT = 1;
/** A file that came to this size gets no more lines: the next one begins. */
const MAX_BYTES = 4 * 1024 * 1024;
/** How many files are kept, the one being written among them. */
const MAX_FILES = 16;
/** How many lines wait in memory while the disk refuses them. */
const MAX_WAITING = 1000;
/** How many lines are written at once. */
const BATCH = 100;
/** How long the node waits, as it stops, for the lines that are left. */
const FLUSH_MS = 2000;
const FILE = /^headless-(\d{6,15})\.jsonl$/;

const KINDS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cacheWrite5m",
  "cacheWrite1h",
] as const;

/** One model's tokens, each kind only when it is known. */
type Tokens = Partial<Record<(typeof KINDS)[number], number>>;
type ByModel = Map<string | null, Tokens>;

/** What ran, in ids alone: never a name, a text or a path. */
export type UsageOf = {
  source: "nanobot" | "memory_summary" | "memory_review";
  runId: string;
  nanobotId?: string;
};

export type UsageLine = UsageOf & {
  v: typeof FORMAT;
  key: string;
  execution: string;
  cli: Engine["id"];
  /** Null when the CLI did not say it, or what it said does not look like a model's name. */
  model: string | null;
  at: string;
  tokens: Tokens;
  partial?: true;
};

/** What looks like a model's name; Google Cloud puts a date or `default` after an `@`. */
const nameOfModel = (said: string | null | undefined): string | null =>
  cliToken.safeParse(said?.replace(/@(?:\d{8}|default)(?=\[|$)/, "")).success
    ? (said ?? null)
    : null;

const add = (to: ByModel, said: string | null | undefined, { ...more }: Tokens): void => {
  const model = nameOfModel(said);
  const sum = to.get(model) ?? {};
  for (const kind of KINDS) if (more[kind] !== undefined) sum[kind] = (sum[kind] ?? 0) + more[kind];
  to.set(model, sum);
};
/** Every token of it once: what was written to the cache is not counted again by how long it lasts. */
const total = (models: Iterable<Tokens>) =>
  [...models].reduce(
    (n, t) => n + (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0),
    0,
  );

/**
 * What one run used, by model, over every CLI process it started. A process tells
 * what it used so far with each answer, so the newest counts and none is added to
 * the one before; what its messages said counts only from there on.
 */
export class UsageTally {
  private readonly execution: string = crypto.randomUUID();
  /** Of the processes that are over. */
  private readonly before: ByModel = new Map();
  /** Of this process: its newest running total. */
  private running: Record<string, Counted> = {};
  /** Of this process, from a CLI that tells each answer's tokens alone. */
  private answers: ByModel = new Map();
  /** Of this process, since its newest answer: each message by its id, as it is told more than once. */
  private messages = new Map<string, Counted & { model?: string }>();
  private model: string | undefined;
  /** It was asked something that it has not answered. */
  private asked = false;
  /** More was used than is known. */
  private partial = false;

  constructor(
    private readonly cli: Engine["id"],
    /** The model it was started with, for a CLI that does not say. */
    private readonly given?: string,
  ) {}

  /** A CLI process starts, and is asked. */
  spawning(): void {
    this.over();
    this.asked = true;
  }

  /** The same process is asked once more. */
  again(): void {
    this.asked = true;
  }

  hear(item: StreamItem): void {
    if (item.kind === "event" && item.event.kind === "init") this.model = item.event.model;
    else if (item.kind === "spent" && item.counted) this.messages.set(item.id, item.counted);
    else if (item.kind === "result") {
      const { models, tokens } = item.result;
      const all = models && total(Object.values(models));
      const known = total(Object.values(this.running)) + total(this.messages.values());
      // One that failed may leave out the call that was cut, as may a total below what was told.
      if (!item.result.ok || (all !== undefined && all < known)) this.partial = true;
      // Below it, as with the zeros of a crash, what was told before stands. All models together:
      // a message and a total may name the same one differently.
      if (all && all >= known) this.running = models;
      else if (!models && tokens && total([tokens])) {
        add(this.answers, this.model ?? this.given, tokens);
        // Claude Code tells there what its main conversation used, and not the rest.
        if (this.cli === "claude") this.partial = true;
      } else return;
      this.messages.clear();
      this.asked = false;
    }
  }

  private over(): void {
    for (const [model, counted] of Object.entries(this.running)) add(this.before, model, counted);
    for (const [model, tokens] of this.answers) add(this.before, model, tokens);
    for (const { model, ...counted } of this.messages.values())
      add(this.before, model ?? this.model ?? this.given, counted);
    this.partial ||= this.asked || this.messages.size > 0;
    this.running = {};
    this.answers = new Map();
    this.messages = new Map();
    this.model = undefined;
    this.asked = false;
  }

  /** The run is over: a line for each model known to have used something, none for what is not known. */
  lines(of: UsageOf, now = Date.now()): UsageLine[] {
    this.over();
    const { execution, cli, partial } = this;
    return [...this.before]
      .filter(([, tokens]) => total([tokens]) > 0)
      .map(([model, tokens]) => ({
        v: FORMAT,
        key: `${execution}/${model ?? ""}`,
        execution,
        source: of.source,
        runId: of.runId,
        ...(of.nanobotId ? { nanobotId: of.nanobotId } : {}),
        cli,
        model,
        at: new Date(now).toISOString(),
        tokens,
        ...(partial ? { partial } : {}),
      }));
  }
}

/**
 * The tokens of the runs whose CLI keeps no record of its own, in files of this
 * computer for another program to read (docs/usage-log.md). Nobody waits for it
 * and nothing it meets reaches who adds a line: what the disk refuses waits in
 * memory for the next line.
 */
export class UsageLog {
  private readonly log: Logger;
  private readonly waiting: UsageLine[] = [];
  private writing: Promise<void> | undefined;
  private failing = false;
  private lost = 0;

  constructor(
    private readonly options: {
      dir: string;
      logger?: Logger;
      maxBytes?: number;
      maxFiles?: number;
      /** The keys and logins kept here: a model's name is what a CLI said, and may repeat one. */
      hidden?: () => Promise<HiddenValues>;
    },
  ) {
    this.log = options.logger ?? silentLogger;
  }

  add(lines: UsageLine[]): void {
    if (!lines.length) return;
    this.waiting.push(...lines);
    const over = this.waiting.length - MAX_WAITING;
    if (over > 0) {
      // The oldest go. As many lines go as are told, also when those in front are being written:
      // the same number leaves with them.
      this.waiting.splice(0, over);
      this.lost += over;
    }
    void this.write();
  }

  /** Waits a moment for what is left to be written. */
  async flush(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, FLUSH_MS);
    await Promise.race([this.write().then(() => this.write()), promise]);
    clearTimeout(timer);
    if (this.waiting.length)
      this.log.warn("token counts were not written in time and may be lost", {
        lines: this.waiting.length + this.lost,
      });
  }

  /** One writer at a time, until nothing waits or the disk refuses. */
  private write(): Promise<void> {
    this.writing ??= this.drain().finally(() => {
      this.writing = undefined;
      // One that came as the last were done.
      if (this.waiting.length && !this.failing) void this.write();
    });
    return this.writing;
  }

  private async drain(): Promise<void> {
    try {
      while (this.waiting.length) {
        const some = this.waiting.slice(0, BATCH);
        const hidden = await this.options.hidden?.();
        await this.append(some.map((line) => `${JSON.stringify(told(line, hidden))}\n`).join(""));
        this.waiting.splice(0, some.length);
      }
      if (this.failing) this.log.info("token counts are written again");
      if (this.lost)
        this.log.warn("token counts were dropped: too many waited", { lines: this.lost });
      this.failing = false;
      this.lost = 0;
    } catch (error) {
      if (this.failing) return;
      this.failing = true;
      this.log.warn("token counts cannot be written now; the newest wait in memory", {
        code: (error as NodeJS.ErrnoException).code ?? "refused",
      });
    }
  }

  private async append(text: string): Promise<void> {
    const { maxBytes = MAX_BYTES, maxFiles = MAX_FILES } = this.options;
    const dir = await privateDir(this.options.dir);
    const newest = (await numbersIn(dir)).at(-1) ?? 1;
    if (!(await appendTo(join(dir, nameOf(newest)), text, maxBytes)))
      await appendTo(join(dir, nameOf(newest + 1)), text);
    // Only once the lines are safe; one that stays goes the next time.
    for (const n of (await numbersIn(dir)).slice(0, -maxFiles))
      await rm(join(dir, nameOf(n)), { force: true }).catch(() => {});
  }
}

/** The line without a kept value in its model's name. */
function told(line: UsageLine, hidden?: HiddenValues): UsageLine {
  if (!line.model || !hidden) return line;
  const model = hidden.hide(line.model);
  return model === line.model ? line : { ...line, model, key: `${line.execution}/${model}` };
}

/** The numbers of the files there, the oldest first. */
const numbersIn = async (dir: string) =>
  (await readdir(dir))
    .map((name) => Number(FILE.exec(name)?.[1]))
    .filter((n) => !Number.isNaN(n))
    .sort((a, b) => a - b);
const nameOf = (n: number) => `headless-${String(n).padStart(6, "0")}.jsonl`;

/** Adds whole lines to a file of this account's alone; false when it is full already. */
async function appendTo(path: string, text: string, maxBytes?: number): Promise<boolean> {
  const { O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  const file = await open(path, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (process.getuid) {
      if (info.uid !== process.getuid()) throw new Error("another account's file");
      if (info.mode & 0o077) await file.chmod(0o600);
    }
    if (maxBytes !== undefined && info.size >= maxBytes) return false;
    // A write that was cut short, by a full disk or a crash, left half a line: it ends there.
    const cut = info.size > 0 && !(await endsLine(file, info.size));
    await file.appendFile(cut ? `\n${text}` : text);
    return true;
  } finally {
    await file.close();
  }
}

async function endsLine(file: FileHandle, size: number): Promise<boolean> {
  const last = Buffer.alloc(1);
  await file.read(last, 0, 1, size - 1);
  return last[0] === 0x0a;
}
