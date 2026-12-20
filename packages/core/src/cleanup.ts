import { randomBytes } from "node:crypto";
import { lstat, readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
  AGENTS_CLEANUP,
  type AgentsRemoved,
  MAX_KEPT_AGENTS,
  PROTOCOL_MAJOR,
} from "@devpit/protocol";
import { canonical } from "./canonical.ts";
import { Conversations } from "./claude/conversations.ts";
import type { Alarm, Clock } from "./clock.ts";
import { removeTree } from "./files.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { DevpitNode } from "./node.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const RECORD = /^([A-Za-z0-9_-]{1,128})\.json$/;
const FIRST_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Claude Code shortens the name of a folder longer than this in a way of its own. */
const LONGEST_NAME = 200;

type Places = { agentsDir: string; conversationsDir: string };

const isFolder = (path: string) =>
  lstat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

/** The agents this computer keeps a folder or conversations of. */
export async function keptAgents({ agentsDir, conversationsDir }: Places): Promise<string[]> {
  const folders = await readdir(agentsDir).catch(() => [] as string[]);
  const records = await readdir(conversationsDir).catch(() => [] as string[]);
  const ids = new Set(folders.filter((name) => ID.test(name)));
  for (const name of records) {
    const id = RECORD.exec(name)?.[1];
    if (id) ids.add(id);
  }
  return [...ids].sort();
}

/**
 * Where Claude Code keeps the conversations the node had as `agentId`: only those
 * the node wrote down, and only where it keeps what ran in that agent's own folder.
 */
export async function conversationsOf(
  agentId: string,
  { agentsDir, conversationsDir }: Places,
): Promise<{ folder: string; paths: string[] }[]> {
  const made = await new Conversations(join(conversationsDir, `${agentId}.json`)).all();
  const name = join(canonical(agentsDir), agentId).replace(/[^A-Za-z0-9]/g, "-");
  if (name.length > LONGEST_NAME) return [];
  const byFolder = new Map<string, string[]>();
  for (const [id, configDir] of Object.entries(made)) {
    if (!ID.test(id)) continue;
    const folder = join(configDir, "projects", name);
    const paths = byFolder.get(folder) ?? [];
    byFolder.set(folder, [...paths, join(folder, `${id}.jsonl`), join(folder, id)]);
  }
  const found = [...byFolder].map(([folder, paths]) => ({ folder, paths }));
  const real = await Promise.all(found.map(({ folder }) => isFolder(folder)));
  // A link there leads to what is not the agent's.
  return found.filter((_, i) => real[i]);
}

export type CleanupOptions = Places & {
  /** The private files of turns, a folder for each agent. */
  turnsDir: string;
  node: Pick<DevpitNode, "announce" | "cloudCan" | "connection" | "on" | "onWelcome" | "send">;
  clock: Clock;
  /** Whether anything of the agent runs, waits to start or may still run. */
  busy: (agentId: string) => boolean;
  /** Takes away what ended sessions left, until `stopped`; says of how many. */
  clearSessions: (stopped: () => boolean) => Promise<number>;
  logger?: Logger;
  firstMs?: number;
  everyMs?: number;
};

/**
 * Once a day, what the node made and nobody needs any more: the folders that
 * ended sessions left, and what it kept of agents the cloud deleted for good.
 */
export class Cleanup {
  private readonly log: Logger;
  private readonly alarms: Alarm[];
  /** What the cloud was asked today; an answer to anything else is no answer. */
  private readonly asked = new Map<string, Set<string>>();
  /** The cloud was away, or too old, when the day's question was due. */
  private due = false;
  private stopped = false;
  private last: Promise<void> = Promise.resolve();

  constructor(private readonly options: CleanupOptions) {
    const { node, clock, firstMs = FIRST_MS, everyMs = DAY_MS } = options;
    this.log = options.logger ?? silentLogger;
    node.announce(AGENTS_CLEANUP);
    node.on("agents.removed", (message) => this.next(() => this.removed(message)));
    node.onWelcome(() => {
      if (this.due) void this.next(() => this.ask());
    });
    const run = () => void this.next(() => this.run());
    this.alarms = [clock.after(firstMs, run), clock.every(everyMs, run)];
  }

  /** Waits for the one it is deleting; nothing more is deleted after. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const alarm of this.alarms) alarm.cancel();
    await this.last;
  }

  /** One thing at a time. */
  private next(work: () => Promise<void>): Promise<void> {
    this.last = this.last
      .then(() => (this.stopped ? undefined : work()))
      .catch((error: Error) => this.log.warn("the daily cleanup failed", { error: error.message }));
    return this.last;
  }

  private async run(): Promise<void> {
    const cleared = await this.options.clearSessions(() => this.stopped);
    if (cleared) this.log.info("cleared what ended sessions left", { sessions: cleared });
    await this.ask();
  }

  private async ask(): Promise<void> {
    const { node } = this.options;
    this.due = !node.connection.online || !node.cloudCan(AGENTS_CLEANUP);
    if (this.due) return;
    this.asked.clear();
    const kept = await keptAgents(this.options);
    for (let at = 0; at < kept.length; at += MAX_KEPT_AGENTS) {
      const agentIds = kept.slice(at, at + MAX_KEPT_AGENTS);
      const queryId = randomBytes(12).toString("hex");
      this.asked.set(queryId, new Set(agentIds));
      node.send({ v: PROTOCOL_MAJOR, type: "agents.kept", queryId, agentIds });
    }
  }

  private async removed({ queryId, agentIds }: AgentsRemoved): Promise<void> {
    const asked = this.asked.get(queryId);
    this.asked.delete(queryId);
    if (!asked) return;
    let gone = 0;
    for (const id of new Set(agentIds)) {
      // Asked of again tomorrow.
      if (this.stopped || !asked.has(id) || this.options.busy(id)) continue;
      await this.forget(id).then(
        () => gone++,
        (error: Error) =>
          this.log.warn("could not delete all that was kept of a deleted agent", {
            agentId: id,
            error: error.message,
          }),
      );
    }
    if (gone) this.log.info("deleted what was kept of deleted agents", { agents: gone });
  }

  /** The record of its conversations goes last: without it, they are not found again. */
  private async forget(id: string): Promise<void> {
    const { agentsDir, conversationsDir, turnsDir } = this.options;
    for (const { folder, paths } of await conversationsOf(id, this.options)) {
      for (const path of paths) await removeTree(path);
      // Only when nothing else is in it: a conversation the person had there stays.
      await rmdir(folder).catch(() => {});
    }
    await removeTree(join(turnsDir, id));
    await removeTree(join(agentsDir, id));
    await rm(join(conversationsDir, `${id}.json`), { force: true });
  }
}
