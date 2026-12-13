import { mkdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { MemoryCategory, MemoryScopeKind } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { flatten, markData } from "../mcp/data.ts";
import { errorOutcome, type McpServer, type ProcessIdentity, textOutcome } from "../mcp/server.ts";
import type { MemoryBackend, MemoryHit } from "./backend.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
export type Scope = { kind: MemoryScopeKind; id: string };
const key = (s: Scope) => `${s.kind}:${s.id}`;

/**
 * Which scopes a process reads and writes (docs/mcp-tools.md). Its identity
 * comes from its token; ids that are not plain ids give no scope.
 */
export function scopesFor(identity: ProcessIdentity): { read: Scope[]; write: Scope[] } {
  const read: Scope[] = [];
  const write: Scope[] = [];
  const add = (kind: MemoryScopeKind, id: string | undefined, writable: boolean) => {
    if (!id || !ID.test(id)) return;
    read.push({ kind, id });
    if (writable) write.push({ kind, id });
  };
  const inTurn = identity.category !== "session";
  const technical = identity.category === "technical" || identity.category === "session";
  add("operator", identity.accountId, identity.category === "assistant");
  if (inTurn) add("agent", identity.agentId, true);
  add("task", identity.taskId, true);
  const ofProject = identity.projectId !== undefined && ID.test(identity.projectId);
  const inProject = technical && ofProject;
  if (inProject) add("project", identity.projectId, true);
  // Company memory is read by processes of one of its projects, written by technical ones.
  if (ofProject) add("company", identity.companyId, inProject);
  return { read, write };
}

const index = z.record(z.string(), z.string());
/** Memories one scope may hold: a looping process fills its own scopes, never another's. */
const MAX_PER_SCOPE = 5_000;
/** A shared scope (task, project, company) holds this many in all; each writer still MAX_PER_SCOPE. */
const MAX_SHARED_SCOPE = 50_000;
const SHARED: ReadonlySet<MemoryScopeKind> = new Set(["task", "project", "company"]);
/** Index entries are `scope` or `scope|writer`: the scope owns the memory, the writer counts it. */
const ownerOf = (entry: string | undefined) => entry?.split("|")[0];
const writerOf = (identity: ProcessIdentity) =>
  `${identity.category}:${identity.sessionId ?? identity.agentId ?? "-"}`;

/** Hits asked of the backend per scope, before the node keeps only its own. */
const FETCH_LIMIT = 50;
/** A report summary kept in project memory: under memory_save's 8000 characters with its prefix. */
const REPORT_SUMMARY_CHARS = 7_000;
const DENIED = "No memory with that id in a scope this process can write.";

export type MemoryOptions = {
  backend: MemoryBackend;
  dir: string;
  logger?: Logger;
  /** Where to find `git`, which makes each scope folder a project of its own for Anchored. */
  env?: Record<string, string | undefined>;
  /** Make scope folders git roots (default). Off only for a backend that keeps scopes apart itself. */
  gitScopes?: boolean;
  /** Characters of memory put in a turn's input. */
  contextBudget?: number;
};

/** The `memory_*` tools over the node's memory backend, with scope enforcement (ADR-0008). */
export class Memory {
  private ids: Record<string, string> | undefined;
  private readonly log: Logger;
  private refusalLogged = new Map<string, number>();
  private prepared = new Set<string>();
  private loading: Promise<Record<string, string>> | undefined;
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: MemoryOptions) {
    this.log = options.logger ?? silentLogger;
  }

  /** The folder that keys a scope; never outside the scopes folder. */
  scopeDir(scope: Scope): string {
    if (!ID.test(scope.id)) throw new Error("invalid scope id");
    const base = resolve(this.options.dir, "scopes");
    const dir = resolve(base, scope.kind, scope.id);
    if (!dir.startsWith(base + sep)) throw new Error("invalid scope id");
    return dir;
  }

  /**
   * A scope's folder, made a git root: Anchored tells projects apart only by
   * git root, and keeps, merges and searches memories per project. Plain
   * folders would share one pool across every scope.
   */
  private async prepareScope(scope: Scope): Promise<string> {
    const dir = this.scopeDir(scope);
    if (this.prepared.has(dir)) return dir;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // `git init` again on a repository only completes it, so a half-made one is repaired.
    if (this.options.gitScopes !== false) {
      const env = this.options.env ?? process.env;
      const git = Bun.which("git", { PATH: env.PATH ?? "" });
      if (!git) throw new Error("git not found: memory scopes cannot be kept apart");
      const proc = Bun.spawn([git, "init", "-q", "--template=", dir], {
        env: { PATH: env.PATH ?? "", HOME: this.options.dir },
        stdout: "ignore",
        stderr: "ignore",
      });
      if ((await proc.exited) !== 0) throw new Error("git init failed for a memory scope");
    }
    this.prepared.add(dir);
    return dir;
  }

  /** Writes one at a time: the cap and the index see every save before the next. */
  private exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.writes.then(run, run);
    this.writes = next.catch(() => {});
    return next;
  }

  /**
   * The id index, the scope boundary. A file that cannot be read or parsed
   * fails closed: rewriting it would drop every memory's owner. Loaded once,
   * so a search and a save starting together share one copy.
   */
  private loadIds(): Promise<Record<string, string>> {
    if (this.ids) return Promise.resolve(this.ids);
    this.loading ??= this.readIds().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async readIds(): Promise<Record<string, string>> {
    const path = join(this.options.dir, "index.json");
    let data: unknown;
    try {
      data = await readJson(path);
    } catch (error) {
      this.log.error("memory index unreadable; memory is off until it is fixed", {
        error: (error as Error).message,
      });
      throw error;
    }
    const parsed = index.safeParse(data ?? {});
    if (!parsed.success) {
      this.log.error("memory index invalid; memory is off until it is fixed", { path });
      throw new Error(`Invalid memory index at ${path}`);
    }
    this.ids ??= parsed.data;
    return this.ids;
  }

  /** A refusal, logged at most once a minute per process and scope (never the content). */
  private denied(
    identity: ProcessIdentity,
    what: string,
    message: string,
    code: "scope_denied" | "limit" = "scope_denied",
  ) {
    const who = `${identity.category}:${identity.agentId ?? identity.sessionId ?? "?"}:${what}`;
    const now = Date.now();
    if (now - (this.refusalLogged.get(who) ?? 0) > 60_000) {
      this.refusalLogged.set(who, now);
      this.log.warn("memory refused", {
        category: identity.category,
        agentId: identity.agentId,
        sessionId: identity.sessionId,
        what,
      });
    }
    return errorOutcome(message, code);
  }

  private async saveIds(): Promise<void> {
    await writePrivateFile(join(this.options.dir, "index.json"), JSON.stringify(this.ids ?? {}));
  }

  save(
    identity: ProcessIdentity,
    scopeKind: MemoryScopeKind,
    content: string,
    category: MemoryCategory,
  ) {
    return this.exclusive(() => this.saveNow(identity, scopeKind, content, category));
  }

  private async saveNow(
    identity: ProcessIdentity,
    scopeKind: MemoryScopeKind,
    content: string,
    category: MemoryCategory,
  ) {
    const scope = scopesFor(identity).write.find((s) => s.kind === scopeKind);
    if (!scope)
      return this.denied(identity, scopeKind, `This process cannot write the ${scopeKind} scope.`);
    const ids = await this.loadIds();
    const owner = key(scope);
    const entry = `${owner}|${writerOf(identity)}`;
    const entries = Object.values(ids);
    // One writer cannot fill a scope it shares with other processes.
    const full = SHARED.has(scope.kind)
      ? entries.filter((e) => e === entry).length >= MAX_PER_SCOPE ||
        entries.filter((e) => ownerOf(e) === owner).length >= MAX_SHARED_SCOPE
      : entries.filter((e) => ownerOf(e) === owner).length >= MAX_PER_SCOPE;
    if (full) {
      return this.denied(
        identity,
        `full:${scopeKind}`,
        `The ${scopeKind} scope is full; forget some memories first.`,
        "limit",
      );
    }
    const dir = await this.prepareScope(scope);
    const id = await this.options.backend.save(dir, content, category);
    // Anchored may merge a save into a memory it already has: one another scope
    // owns stays that scope's.
    if (ids[id] !== undefined && ownerOf(ids[id]) !== owner) {
      this.log.warn("memory save resolved to a memory of another scope; ownership kept", {
        scope: scopeKind,
      });
      return this.denied(identity, scopeKind, "This memory could not be saved.");
    }
    ids[id] = entry;
    await this.saveIds();
    if (scope.kind === "operator")
      this.log.info("operator memory saved", { category: identity.category, id });
    return textOutcome(`Saved ${category} memory ${id} in the ${scopeKind} scope.`);
  }

  /** Who changed which memory of which scope kind; never its content. */
  private record(identity: ProcessIdentity, id: string) {
    return {
      id,
      scope: ownerOf(this.ids?.[id])?.split(":")[0],
      category: identity.category,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
    };
  }

  private async writableId(identity: ProcessIdentity, id: string): Promise<boolean> {
    const owner = ownerOf((await this.loadIds())[id]);
    return owner !== undefined && scopesFor(identity).write.some((s) => key(s) === owner);
  }

  update(
    identity: ProcessIdentity,
    id: string,
    change: { content?: string; category?: MemoryCategory },
  ) {
    return this.exclusive(() => this.updateNow(identity, id, change));
  }

  private async updateNow(
    identity: ProcessIdentity,
    id: string,
    change: { content?: string; category?: MemoryCategory },
  ) {
    if (!(await this.writableId(identity, id))) return this.denied(identity, "update", DENIED);
    await this.options.backend.update(id, change);
    this.log.info("memory updated", this.record(identity, id));
    return textOutcome(`Updated memory ${id}.`);
  }

  forget(identity: ProcessIdentity, id: string) {
    return this.exclusive(() => this.forgetNow(identity, id));
  }

  private async forgetNow(identity: ProcessIdentity, id: string) {
    if (!(await this.writableId(identity, id))) return this.denied(identity, "forget", DENIED);
    await this.options.backend.forget(id);
    this.log.info("memory forgotten", this.record(identity, id));
    const ids = await this.loadIds();
    delete ids[id];
    await this.saveIds();
    return textOutcome(`Forgot memory ${id}.`);
  }

  /** Hits from the scopes the process reads, filtered to ids the node saved there. */
  async search(
    identity: ProcessIdentity,
    query: string,
    options: { scopes?: MemoryScopeKind[]; category?: MemoryCategory; limit?: number } = {},
  ): Promise<(MemoryHit & { scope: MemoryScopeKind })[]> {
    const ids = await this.loadIds();
    const readable = scopesFor(identity).read.filter(
      (s) => !options.scopes || options.scopes.includes(s.kind),
    );
    const limit = options.limit ?? 10;
    const found: (MemoryHit & { scope: MemoryScopeKind })[] = [];
    const owners = new Set(Object.values(ids).map(ownerOf));
    for (const scope of readable) {
      // A scope with nothing saved is not searched: an unprepared folder is no project.
      if (!owners.has(key(scope))) continue;
      // Ask for more than needed, so hits the backend files elsewhere cannot
      // crowd this scope's own out before the node's filter.
      const hits = await this.options.backend.search(
        await this.prepareScope(scope),
        query,
        Math.max(limit, FETCH_LIMIT),
        options.category,
      );
      for (const hit of hits)
        if (ownerOf(ids[hit.id]) === key(scope)) found.push({ ...hit, scope: scope.kind });
    }
    return found.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit);
  }

  /** Memory for a turn's prompt: operator preferences first, then hits on the input, within the budget. */
  async context(
    identity: ProcessIdentity,
    query: string,
    budget = this.options.contextBudget ?? 4000,
    mark = true,
  ): Promise<string | undefined> {
    const seen = new Set<string>();
    const picked: string[] = [];
    let used = 0;
    const take = (hit: MemoryHit & { scope: MemoryScopeKind }) => {
      if (seen.has(hit.id)) return;
      const line = `- [${hit.scope}/${hit.category}] ${flatten(hit.content)}`;
      if (used + line.length + 1 > budget) return;
      seen.add(hit.id);
      picked.push(line);
      used += line.length + 1;
    };
    const preferences = await this.search(identity, "operator preferences and standing rules", {
      scopes: ["operator"],
      category: "preference",
      limit: 10,
    }).catch(() => []);
    for (const hit of preferences) take(hit);
    // The operator's own memories on this subject come before what shared scopes hold.
    const standing = await this.search(identity, query.slice(0, 2000) || "current task", {
      scopes: ["operator"],
      limit: 5,
    }).catch(() => []);
    for (const hit of standing) take(hit);
    const relevant = await this.search(identity, query.slice(0, 2000) || "current task", {
      limit: 20,
    }).catch(() => []);
    for (const hit of relevant) take(hit);
    if (!picked.length) return undefined;
    const text = `Memories relevant to this turn:\n${picked.join("\n")}`;
    return mark ? markData(text, "devpit:memory") : text;
  }

  /** Registers the `memory_*` tools on the devpit MCP. */
  register(mcp: McpServer): void {
    const guard =
      (
        fn: (
          args: Record<string, unknown>,
          identity: ProcessIdentity,
        ) => Promise<ReturnType<typeof textOutcome>>,
      ) =>
      async (args: Record<string, unknown>, identity: ProcessIdentity) => {
        try {
          return await fn(args, identity);
        } catch (error) {
          this.log.error("memory call failed", { error: (error as Error).message });
          return errorOutcome(
            "Memory is not available on this node right now.",
            "memory_unavailable",
          );
        }
      };
    mcp.register(
      "memory_save",
      guard((a, id) =>
        this.save(id, a.scope as MemoryScopeKind, String(a.content), a.category as MemoryCategory),
      ),
    );
    mcp.register(
      "memory_update",
      guard((a, id) =>
        this.update(id, String(a.id), {
          ...(typeof a.content === "string" ? { content: a.content } : {}),
          ...(typeof a.category === "string" ? { category: a.category as MemoryCategory } : {}),
        }),
      ),
    );
    mcp.register(
      "memory_forget",
      guard((a, id) => this.forget(id, String(a.id))),
    );
    mcp.register(
      "memory_search",
      guard(async (a, id) => {
        const hits = await this.search(id, String(a.query), {
          ...(Array.isArray(a.scopes) ? { scopes: a.scopes as MemoryScopeKind[] } : {}),
          ...(typeof a.category === "string" ? { category: a.category as MemoryCategory } : {}),
          ...(typeof a.limit === "number" ? { limit: a.limit } : {}),
        });
        if (!hits.length) return textOutcome("No memories found.", true);
        return textOutcome(
          hits.map((h) => `${h.id} [${h.scope}/${h.category}] ${flatten(h.content)}`).join("\n"),
          true,
        );
      }),
    );
    mcp.register(
      "memory_context",
      guard(async (a, id) =>
        textOutcome(
          (await this.context(id, String(a.query ?? ""), 8000, false)) ?? "No memories yet.",
          true,
        ),
      ),
    );
  }

  /** A session's finished report becomes a summary in its project's memory, while `when` holds. */
  rememberReports(mcp: McpServer, when: () => boolean = () => true): void {
    mcp.observe(({ identity, tool, args }) => {
      if (
        !when() ||
        tool !== "report" ||
        args.status !== "done" ||
        identity.category !== "session" ||
        !identity.projectId
      )
        return;
      const full = String(args.summary ?? "");
      const summary =
        full.length > REPORT_SUMMARY_CHARS ? `${full.slice(0, REPORT_SUMMARY_CHARS)}…` : full;
      if (!summary) return;
      this.save(
        identity,
        "project",
        `Session report (task ${identity.taskId ?? "?"}): ${summary}`,
        "summary",
      ).then(
        (outcome) => {
          // A refusal is an outcome, not a throw: it is already logged as one.
          if (!outcome.ok) return;
          this.log.info("saved a session report in its project's memory", {
            sessionId: identity.sessionId,
            projectId: identity.projectId,
            id: /memory (\S+) in/.exec(outcome.content[0]?.text ?? "")?.[1],
          });
        },
        (error: Error) =>
          this.log.warn("could not save the report summary", { error: error.message }),
      );
    });
  }

  close(): void {
    this.options.backend.close();
  }
}
