import { mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MemoryCategory } from "@devpit/protocol";
import { lines } from "../claude/stream.ts";
import { type Alarm, Clock } from "../clock.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { MemoryBackend, MemoryHit } from "./backend.ts";

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/** What the sidecar inherits: enough to run, nothing that could point it at another store. */
const SIDECAR_ENV = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"];

export type AnchoredOptions = {
  /** The environment to take the sidecar's few variables from. */
  env?: Record<string, string | undefined>;
  /** The home of an Anchored already on the computer, whose model files are linked. */
  personalHome?: string;
  /** How long one call may take. */
  timeoutMs?: number;
  /** How long it stays after its last call; the next one starts it again. */
  idleMs?: number;
  clock?: Clock;
};

const IDLE_MS = 10 * 60_000;

const decode = (s: string) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

/**
 * The node's own Anchored (ADR-0008), started as `anchored serve` with its own
 * HOME under the node's memory folder, apart from any personal Anchored. The
 * embedding model files of an Anchored already on the computer are linked in,
 * not copied, when present.
 */
export class AnchoredBackend implements MemoryBackend {
  private proc: ReturnType<typeof Bun.spawn> | undefined;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private ready: Promise<void> | undefined;
  private idle: Alarm | undefined;
  private readonly clock: Clock;
  private readonly log: Logger;

  constructor(
    private readonly bin: string,
    private readonly home: string,
    logger?: Logger,
    private readonly options: AnchoredOptions = {},
  ) {
    this.log = logger ?? silentLogger;
    this.clock = options.clock ?? new Clock();
  }

  private shareModels(): void {
    const own = join(this.home, ".anchored", "data");
    mkdirSync(own, { recursive: true, mode: 0o700 });
    const personal = join(this.options.personalHome ?? homedir(), ".anchored", "data");
    for (const dir of ["onnx", "lib"]) {
      try {
        symlinkSync(join(personal, dir), join(own, dir));
      } catch {
        // Already linked, or nothing to share: Anchored downloads it on first use.
      }
    }
  }

  private sidecarEnv(): Record<string, string> {
    const from = this.options.env ?? process.env;
    const out: Record<string, string> = {};
    for (const name of SIDECAR_ENV) {
      const value = from[name];
      if (value !== undefined) out[name] = value;
    }
    return out;
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      this.shareModels();
      const proc = Bun.spawn([this.bin, "serve"], {
        cwd: this.home,
        env: { ...this.sidecarEnv(), HOME: this.home, ANCHORED_NO_AUTOUPDATE: "1" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      this.proc = proc;
      (async () => {
        for await (const line of lines(proc.stdout)) {
          let message: { id?: number; result?: unknown; error?: { message?: string } };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (typeof message.id !== "number") continue;
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.error) pending.reject(new Error(message.error.message ?? "anchored error"));
          else pending.resolve(message.result);
        }
      })().catch(() => {});
      proc.exited.then((code) => {
        if (this.proc !== proc) return;
        this.log.warn("anchored exited", { code });
        this.proc = undefined;
        this.ready = undefined;
        for (const [id, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error("anchored exited"));
          this.pending.delete(id);
        }
      });
      await this.rpc("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "devpit-node", version: "1" },
      });
      this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();
    this.ready.catch(() => {
      this.ready = undefined;
    });
    return this.ready;
  }

  private write(message: unknown): void {
    const stdin = this.proc?.stdin;
    if (!stdin || typeof stdin === "number") throw new Error("anchored is not running");
    stdin.write(`${JSON.stringify(message)}\n`);
    stdin.flush();
  }

  private rpc(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("anchored did not answer in time"));
      }, this.options.timeoutMs ?? 60_000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  private async tool(name: string, args: Record<string, unknown>): Promise<string> {
    this.idle?.cancel();
    await this.start();
    const result = (await this.rpc("tools/call", { name, arguments: args }).finally(() =>
      this.rest(),
    )) as {
      content?: { text?: string }[];
      isError?: boolean;
    };
    const text = (result.content ?? []).map((c) => c.text ?? "").join("\n");
    if (result.isError) throw new Error(text.slice(0, 200) || `${name} failed`);
    return text;
  }

  /** With nothing asked of it for a while it is ended: it holds tens of MB only to wait. */
  private rest(): void {
    this.idle?.cancel();
    this.idle = this.clock.after(this.options.idleMs ?? IDLE_MS, () => {
      if (!this.pending.size) this.close();
    });
  }

  async save(scopeDir: string, content: string, category: MemoryCategory): Promise<string> {
    const text = await this.tool("anchored_save", {
      content,
      category,
      cwd: scopeDir,
      scope: "project",
    });
    const id = /memory\s+([0-9a-f]{8,64})/i.exec(text)?.[1];
    if (!id) throw new Error("anchored did not return a memory id");
    return id;
  }

  async search(
    scopeDir: string,
    query: string,
    limit: number,
    category?: MemoryCategory,
  ): Promise<MemoryHit[]> {
    const text = await this.tool("anchored_search", {
      query,
      cwd: scopeDir,
      max_results: limit,
      ...(category ? { category } : {}),
    });
    const hits: MemoryHit[] = [];
    for (const m of text.matchAll(
      /<hit id="([^"]+)" category="([^"]*)"(?: score="([^"]*)")?[^>]*>([\s\S]*?)<\/hit>/g,
    )) {
      const score = Number(m[3]);
      hits.push({
        id: m[1] ?? "",
        category: m[2] ?? "",
        content: decode(m[4] ?? ""),
        ...(Number.isFinite(score) ? { score } : {}),
      });
    }
    return hits;
  }

  async update(id: string, change: { content?: string; category?: MemoryCategory }): Promise<void> {
    await this.tool("anchored_update", { id, ...change });
  }

  async forget(id: string): Promise<void> {
    await this.tool("anchored_forget", { id });
  }

  close(): void {
    this.idle?.cancel();
    const proc = this.proc;
    this.proc = undefined;
    this.ready = undefined;
    proc?.kill();
  }
}
