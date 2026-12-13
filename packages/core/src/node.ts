import { freemem, loadavg, totalmem } from "node:os";
import {
  type CloudToNode,
  type ErrorInfo,
  type Limits,
  type McpState,
  type NodeHealth,
  type NodeRuntime,
  type NodeSettings,
  type NodeToCloud,
  PROTOCOL_MAJOR,
  PROTOCOL_VERSION,
  type Welcome,
} from "@devpit/protocol";
import { AllowList, type AllowListChange } from "./allowlist.ts";
import { Connection, type ConnectionState, type SocketFactory } from "./connection.ts";
import type { Credentials } from "./credentials.ts";
import { type Detected, detect as defaultDetect } from "./detect.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { NodePaths } from "./paths.ts";
import { type LocalReport, SettingsStore } from "./settings.ts";
import { writeRuntimeState } from "./state.ts";

/** Handles one kind of cloud message; registered by the node's features. */
export type MessageHandler = (message: CloudToNode) => void | Promise<void>;

export type NodeOptions = {
  paths: NodePaths;
  credentials: Credentials;
  url: string;
  version: string;
  os: NodeSettings["os"];
  arch: NodeSettings["arch"];
  defaultName: string;
  logger?: Logger;
  detect?: () => Promise<Detected>;
  /** What the CLIs are looked for and asked with; the process's own by default. */
  env?: Record<string, string | undefined>;
  createSocket?: SocketFactory;
  healthEverySec?: number;
  backoff?: { baseMs: number; maxMs: number };
};

/** What one session's processes use. */
export type SessionUse = NonNullable<NodeHealth["sessionUse"]>[number];

/** As many as the wire takes. */
const MAX_CLI_SERVERS = 64;

/** The running node: one connection, its settings, its allow-list and the features. */
export class DevpitNode {
  readonly settings: SettingsStore;
  readonly allowList: AllowList;
  readonly connection: Connection;
  readonly log: Logger;
  private detected: Detected = { clis: [], tmux: { installed: false } };
  private local: LocalReport = {};
  private handlers = new Map<string, MessageHandler>();
  private counters = { sessions: () => 0, turns: () => 0 };
  private use: () => Promise<SessionUse[]> = async () => [];
  private runtime: (() => Promise<NodeRuntime>) | undefined;
  private lastRuntime: NodeRuntime | undefined;
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private unwatch: (() => void) | undefined;
  private allowListListeners = new Set<(change: AllowListChange) => void>();
  private readonly startedAt = Date.now();
  private stateWrite: Promise<void> = Promise.resolve();
  private lastState: ConnectionState = { kind: "idle" };
  /** The counts the state file has; none before its first write and after the stop. */
  private written: { sessions: number; turns: number; states: string } | undefined;
  private states: (() => NodeRuntime["sessionsByState"]) | undefined;
  private disconnectListeners: (() => void)[] = [];
  private cliServers: Pick<McpState, "cli" | "allowed" | "servers"> | undefined;
  private welcomeListeners: ((welcome: Welcome) => void)[] = [];
  private features = new Map<string, () => boolean>();

  constructor(private readonly options: NodeOptions) {
    this.log = options.logger ?? silentLogger;
    this.settings = new SettingsStore(options.paths.settings, options.credentials.nodeId);
    this.allowList = new AllowList(options.paths.allowlist, options.paths.home);
    this.connection = new Connection({
      url: options.url,
      token: options.credentials.token,
      logger: this.log,
      ...(options.createSocket ? { createSocket: options.createSocket } : {}),
      ...(options.backoff ? { backoff: options.backoff } : {}),
      hello: () => ({
        protocol: PROTOCOL_VERSION,
        node: { version: options.version, os: options.os, arch: options.arch },
        capabilities: this.capabilities(),
      }),
      onOnline: (welcome) => {
        this.cloudKnows = new Set(welcome.capabilities);
        for (const listener of this.welcomeListeners) listener(welcome);
        this.sendSettings();
        this.sendCliServers();
        this.sendHealth();
      },
      onState: (state) => {
        const was = this.lastState.kind;
        this.lastState = state;
        if (was === "online" && state.kind !== "online") {
          for (const listener of this.disconnectListeners) listener();
        }
        this.persistState(state);
      },
      onMessage: (message) => this.dispatch(message),
    });
    this.on("settings.set", (m) => this.onSettingsSet(m));
    this.on("allowlist.set", (m) => {
      this.log.warn("refused an allow-list sent by the cloud");
      this.sendError(
        { code: "refused", message: "The allow-list is set on the node itself." },
        m.id,
      );
    });
  }

  private loading: Promise<void> | undefined;

  /** Reads settings and the allow-list from disk, once; `start` does it too. */
  load(): Promise<void> {
    this.loading ??= (async () => {
      await this.settings.load();
      const refused = await this.allowList.load();
      if (refused.length) this.log.warn("ignored allow-list entries", { refused: refused.length });
    })();
    return this.loading;
  }

  async start(): Promise<void> {
    await this.load();
    this.detected = await (
      this.options.detect ??
      (() => defaultDetect(this.options.env ? { env: this.options.env } : {}))
    )();
    this.unwatch = this.allowList.watch(
      (change) => {
        // Local log only: which folders agents gained or lost.
        for (const folder of change.added) this.log.info("folder allowed", { folder });
        for (const folder of change.removed) this.log.info("folder no longer allowed", { folder });
        for (const listener of this.allowListListeners) listener(change);
        if (change.refused.length) {
          this.log.warn("ignored allow-list entries", { refused: change.refused.length });
        }
        this.sendSettings();
      },
      (error, kind) => {
        const message = {
          unreadable: "could not read the allow-list; no folder is allowed until it is fixed",
          unwatched: "cannot watch the allow-list for changes; checking it every 2 s",
          callback: "could not apply an allow-list change",
        }[kind];
        this.log.warn(message, { error: error.message });
      },
    );
    this.connection.start();
    const every = (this.options.healthEverySec ?? 60) * 1000;
    this.healthTimer = setInterval(() => this.sendHealth(), every);
  }

  async stop(): Promise<void> {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.unwatch?.();
    this.connection.stop();
    this.written = undefined;
    // A start after this reads the files again.
    this.loading = undefined;
    await this.stateWrite;
  }

  /** Calls back with each welcome, before anything the cloud sends after it. */
  onWelcome(listener: (welcome: Welcome) => void): void {
    this.welcomeListeners.push(listener);
  }

  /** Has each `hello` from the next say that this node does `capability`, while `when` holds. */
  announce(capability: string, when: () => boolean = () => true): void {
    this.features.set(capability, when);
  }

  /** Calls back each time a welcomed connection is lost. */
  onDisconnect(listener: () => void): void {
    this.disconnectListeners.push(listener);
  }

  /** Calls `listener` on each change of the allow-list file; returns how to stop. */
  onAllowListChange(listener: (change: AllowListChange) => void): () => void {
    this.allowListListeners.add(listener);
    return () => this.allowListListeners.delete(listener);
  }

  /** Registers the handler for one cloud message type. */
  on<T extends CloudToNode["type"]>(
    type: T,
    handler: (message: Extract<CloudToNode, { type: T }>) => void | Promise<void>,
  ): void {
    this.handlers.set(type, handler as MessageHandler);
  }

  /** Lets the sessions report what each one's processes use, for health. */
  measure(get: () => Promise<SessionUse[]>): void {
    this.use = get;
  }

  /** Lets the node report what it costs itself, for health and status. */
  describe(get: () => Promise<NodeRuntime>): void {
    this.runtime = get;
  }

  /** Lets features report what they run, for health and status. */
  count(kind: "sessions" | "turns", get: () => number): void {
    this.counters[kind] = get;
  }

  /** Lets the sessions say how many are in each state, for status as it is now. */
  countStates(get: () => NodeRuntime["sessionsByState"]): void {
    this.states = get;
  }

  /** What runs may have changed: `devpit-node status` reads the counts from the state file. */
  recount(): void {
    const { written, counters } = this;
    if (!written) return;
    const same =
      written.sessions === counters.sessions() &&
      written.turns === counters.turns() &&
      written.states === JSON.stringify(this.states?.());
    if (!same) this.persistState(this.lastState);
  }

  /** False when the message was dropped (over the size limit). Throws when it fails its schema. */
  send(message: NodeToCloud): boolean {
    return this.connection.send(message);
  }

  sendError(error: ErrorInfo, re?: string, subject?: string): void {
    this.send({
      v: PROTOCOL_MAJOR,
      type: "error",
      ...error,
      ...(re ? { re } : {}),
      ...(subject ? { subject } : {}),
    });
  }

  get credentials(): Credentials {
    return this.options.credentials;
  }

  get detection(): Detected {
    return this.detected;
  }

  snapshot(): NodeSettings {
    return this.settings.snapshot({
      defaultName: this.options.defaultName,
      os: this.options.os,
      arch: this.options.arch,
      nodeVersion: this.options.version,
      detected: this.detected,
      folders: this.allowList.list(),
      local: this.local,
    });
  }

  /**
   * Notes what the operator chose and the node found on this computer, as last
   * read; a change goes out in settings.state. The web only shows it.
   */
  note(report: LocalReport): void {
    const next = { ...this.local, ...report };
    if (Bun.deepEquals(next, this.local)) return;
    this.local = next;
    if (this.connection.online) this.sendSettings();
  }

  /** The most this computer takes, as last read; a change goes out in settings.state. */
  noteCeiling(ceiling: Required<Limits>): void {
    if (Bun.deepEquals(ceiling, this.settings.ceiling)) return;
    this.settings.ceiling = ceiling;
    if (this.connection.online) this.sendSettings();
  }

  private cloudKnows: ReadonlySet<string> = new Set();

  /** Whether the cloud, as it last said, understands something this version's messages added. */
  cloudCan(capability: string): boolean {
    return this.cloudKnows.has(capability);
  }

  /** Tells the web which MCP servers the operator's own CLI has; a change only. */
  noteCliServers(report: Pick<McpState, "cli" | "allowed" | "servers">): void {
    const next = { ...report, servers: report.servers.slice(0, MAX_CLI_SERVERS) };
    if (Bun.deepEquals(next, this.cliServers)) return;
    this.cliServers = next;
    if (this.connection.online) this.sendCliServers();
  }

  private sendCliServers(): void {
    if (this.cliServers) this.send({ v: PROTOCOL_MAJOR, type: "mcp.state", ...this.cliServers });
  }

  /** So the web shows a terminal read-only before anything typed is refused. */
  noteTerminalInput(allowed: boolean): void {
    this.note({ terminalInput: allowed });
  }

  sendSettings(re?: string): void {
    this.send({
      v: PROTOCOL_MAJOR,
      type: "settings.state",
      ...(re ? { re } : {}),
      version: this.settings.version,
      settings: this.snapshot(),
    });
  }

  async sendHealth(): Promise<void> {
    const sessionUse = await this.use().catch(() => []);
    const runtime = await this.runtime?.().catch(() => undefined);
    if (runtime) this.noteRuntime(runtime);
    const [load1] = loadavg();
    this.send({
      v: PROTOCOL_MAJOR,
      type: "node.health",
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      ...(load1 !== undefined ? { load1 } : {}),
      memory: {
        totalMb: Math.floor(totalmem() / 1048576),
        freeMb: Math.floor(freemem() / 1048576),
      },
      clis: this.detected.clis,
      tmux: this.detected.tmux,
      sessions: this.counters.sessions(),
      turns: this.counters.turns(),
      sessionUse: sessionUse.slice(0, 64),
      ...(runtime ? { runtime } : {}),
    });
  }

  /** Kept for `devpit-node status`; written only when it would read differently there. */
  private noteRuntime(runtime: NodeRuntime): void {
    const before = this.lastRuntime;
    const coarse = ({ memoryBytes, cpuPercent, sessionsByState, queue, pressure }: NodeRuntime) =>
      JSON.stringify([
        Math.round(memoryBytes / 2 ** 23),
        Math.round(cpuPercent),
        sessionsByState,
        queue,
        pressure,
      ]);
    if (before && coarse(before) === coarse(runtime)) return;
    this.lastRuntime = runtime;
    if (this.written) this.persistState(this.lastState);
  }

  private capabilities(): string[] {
    const caps: string[] = ["mcp", "session.resume", "session.idle_close"];
    for (const [capability, when] of this.features) if (when()) caps.push(capability);
    if (this.detected.tmux.installed) caps.push("tmux");
    for (const cli of this.detected.clis) if (cli.installed) caps.push(cli.name);
    return caps;
  }

  private async onSettingsSet(
    message: Extract<CloudToNode, { type: "settings.set" }>,
  ): Promise<void> {
    const applied = await this.settings.apply(message);
    this.log.info(applied ? "settings changed" : "ignored an older settings change", {
      version: message.version,
      fields: Object.keys(message.settings).join(","),
    });
    const { ceiling } = this.settings;
    const asked = Object.entries(message.settings.limits ?? {}) as [keyof Limits, number][];
    const over = asked.filter(([limit, value]) => value > ceiling[limit]);
    if (applied && over.length)
      this.log.warn("the cloud asked for more than this computer's limits: they hold", {
        asked: over.map(([limit, value]) => `${limit} ${value}`).join(", "),
        hold: over.map(([limit]) => `${limit} ${ceiling[limit]}`).join(", "),
      });
    this.sendSettings(message.id);
  }

  private dispatch(message: CloudToNode): void {
    const handler = this.handlers.get(message.type);
    if (!handler) {
      this.log.debug("no handler for message", { type: message.type });
      return;
    }
    Promise.resolve()
      .then(() => handler(message))
      .catch((error: Error) => {
        this.log.error("handler failed", { type: message.type, error: error.message });
      });
  }

  private persistState(state: ConnectionState): void {
    const now = new Date().toISOString();
    const counts = { sessions: this.counters.sessions(), turns: this.counters.turns() };
    const states = this.states?.();
    this.written = { ...counts, states: JSON.stringify(states) };
    const runtime = this.lastRuntime && {
      ...this.lastRuntime,
      ...(states ? { sessionsByState: states } : {}),
    };
    const value = {
      pid: process.pid,
      startedAt: new Date(this.startedAt).toISOString(),
      updatedAt: now,
      connection: state.kind,
      version: this.options.version,
      ...(state.kind === "online"
        ? { nodeId: state.nodeId }
        : { nodeId: this.options.credentials.nodeId }),
      ...(state.kind === "refused" ? { refusedReason: state.reason } : {}),
      ...counts,
      ...(runtime ? { runtime } : {}),
    };
    this.stateWrite = this.stateWrite
      .then(() => writeRuntimeState(this.options.paths.state, value))
      .catch((error: Error) => {
        this.log.warn("could not write the state file for status", { error: error.message });
      });
  }
}
