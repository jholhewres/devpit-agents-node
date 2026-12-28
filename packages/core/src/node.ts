import {
  CLI_CONNECTORS,
  CLI_SERVERS_BEFORE,
  type CliInfo,
  type CloudToNode,
  type ErrorInfo,
  type Limits,
  MAX_CLI_SERVERS,
  MAX_HELD_TURNS,
  type McpState,
  type NodeSettings,
  type NodeToCloud,
  PROTOCOL_MAJOR,
  PROTOCOL_VERSION,
  type RefusedReason,
  type Welcome,
} from "@devpit/protocol";

import { AllowList, type AllowListChange } from "./allowlist.ts";
import { profileFolders } from "./config.ts";
import { Connection, type ConnectionState, type SocketFactory } from "./connection.ts";
import type { Credentials } from "./credentials.ts";
import { type Detected, detect as defaultDetect } from "./detect.ts";
import { type Logger, silentLogger } from "./logger.ts";
import type { NodePaths } from "./paths.ts";
import { type LocalReport, SettingsStore } from "./settings.ts";
import { type NodeRuntime, writeRuntimeState } from "./state.ts";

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
  /** The home whose common folders open by themselves; by default the account's. */
  home?: string;
  logger?: Logger;
  detect?: () => Promise<Detected>;
  /** What the CLIs are looked for and asked with; the process's own by default. */
  env?: Record<string, string | undefined>;
  createSocket?: SocketFactory;
  /** How often what the node costs is looked at. */
  lookEverySec?: number;
  backoff?: { baseMs: number; maxMs: number };
};

/** The MCP servers the operator's CLI has, as the web is told. */
type CliServersReport = Pick<McpState, "cli" | "allowed" | "skills" | "servers" | "problem">;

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
  private runtime: (() => Promise<NodeRuntime>) | undefined;
  private lastRuntime: NodeRuntime | undefined;
  private lookTimer: ReturnType<typeof setInterval> | undefined;
  private unwatch: (() => void) | undefined;
  private allowListListeners = new Set<(change: AllowListChange) => void>();
  private readonly startedAt = Date.now();
  private stateWrite: Promise<void> = Promise.resolve();
  private lastState: ConnectionState = { kind: "idle" };
  /** The counts the state file has; none before its first write and after the stop. */
  private written: { sessions: number; turns: number; states: string } | undefined;
  private states: (() => NodeRuntime["sessionsByState"]) | undefined;
  private disconnectListeners: (() => void)[] = [];
  private cliServers: CliServersReport | undefined;
  private refusedListeners: ((reason: RefusedReason) => void)[] = [];
  private welcomeListeners: ((welcome: Welcome) => void)[] = [];
  private features = new Map<string, () => boolean>();
  /** What the last hello said it does. */
  private said: string[] = [];

  constructor(private readonly options: NodeOptions) {
    this.log = options.logger ?? silentLogger;
    this.settings = new SettingsStore(options.paths.settings, options.credentials.nodeId);
    this.allowList = new AllowList(
      options.paths.allowlist,
      options.paths.home,
      options.home,
      undefined,
      () => profileFolders(options.paths.config, options.env ?? process.env),
    );
    this.connection = new Connection({
      url: options.url,
      token: options.credentials.token,
      logger: this.log,
      ...(options.createSocket ? { createSocket: options.createSocket } : {}),
      ...(options.backoff ? { backoff: options.backoff } : {}),
      hello: () => {
        this.said = this.capabilities();
        return {
          protocol: PROTOCOL_VERSION,
          node: { version: options.version, os: options.os, arch: options.arch },
          capabilities: this.said,
          ...this.holding(),
        };
      },
      onOnline: (welcome) => {
        this.cloudKnows = new Set(welcome.capabilities);
        for (const listener of this.welcomeListeners) listener(welcome);
        this.sendSettings();
        this.sendCliServers();
        this.look();
      },
      onState: (state) => {
        const was = this.lastState.kind;
        this.lastState = state;
        const refused = state.kind === "refused" && was !== "refused";
        if ((was === "online" && state.kind !== "online") || refused) {
          for (const listener of this.disconnectListeners) listener();
        }
        this.persistState(state);
        if (state.kind === "refused")
          for (const listener of this.refusedListeners) listener(state.reason);
      },
      onMessage: (message) => this.dispatch(message),
    });
  }

  private loading: Promise<void> | undefined;
  private started = false;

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
    this.started = true;
    await this.load();
    this.detected = await this.detect();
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
    const every = (this.options.lookEverySec ?? 60) * 1000;
    this.lookTimer = setInterval(() => this.look(), every);
  }

  private detect(): Promise<Detected> {
    const { detect, env } = this.options;
    return detect ? detect() : defaultDetect(env ? { env } : {});
  }

  /** Looks for the CLIs again: one may have been installed, or logged in to, since. */
  async lookAgain(): Promise<void> {
    const before = this.detected;
    const now = await this.detect();
    if (!this.started || Bun.deepEquals(now, before)) return;
    const said = ({ clis, tmux }: Detected) => [
      tmux.installed,
      ...clis.filter((c) => c.installed).map((c) => c.name),
    ];
    const same = Bun.deepEquals(said(now), said(before));
    // Connecting again could end a turn: it is seen at a later look.
    if (!same && this.counters.turns()) return;
    this.detected = now;
    // Away from the cloud, it says so as it connects again.
    if (!this.connection.online) return;
    if (same) {
      this.sendSettings();
      return;
    }
    // Which CLIs there are, and tmux, is said as the node connects.
    this.connection.stop();
    this.connection.start();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.lookTimer) clearInterval(this.lookTimer);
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

  /**
   * Connects again when the cloud was told otherwise of `capability` than holds now. For
   * a moment in which nothing runs: what does belongs to the connection it began on.
   */
  sayAgain(capability: string): void {
    const holds = this.features.get(capability)?.() ?? false;
    if (!this.connection.online || this.said.includes(capability) === holds) return;
    if (this.connection.renew()) this.log.info("told the cloud anew what it does", { capability });
  }

  /** Calls back each time a welcomed connection is lost, and when the cloud refuses to have it back. */
  onDisconnect(listener: () => void): void {
    this.disconnectListeners.push(listener);
  }

  /** Calls back when the cloud refuses this node, which then connects no more by itself. */
  onRefused(listener: (reason: RefusedReason) => void): void {
    this.refusedListeners.push(listener);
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

  /** Lets the node report what it costs itself, for status. */
  describe(get: () => Promise<NodeRuntime>): void {
    this.runtime = get;
  }

  /** Lets features report what they run, for status. */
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

  /** Sends now or not at all: never kept for the next connection. */
  sendNow(message: NodeToCloud): boolean {
    return this.connection.sendNow(message);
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
      automatic: this.allowList.automatic,
      free: this.allowList.free,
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

  /** Whether a CLI can be used, as last read; a change goes out in settings.state. */
  noteLogin(name: CliInfo["name"], loggedIn: boolean): void {
    const cli = this.detected.clis.find((each) => each.name === name);
    if (!cli || cli.loggedIn === loggedIn) return;
    cli.loggedIn = loggedIn;
    if (this.connection.online) this.sendSettings();
  }

  /** The most this computer takes, as last read; a change goes out in settings.state. */
  noteCeiling(ceiling: Required<Limits>): void {
    if (Bun.deepEquals(ceiling, this.settings.ceiling)) return;
    this.settings.ceiling = ceiling;
    if (this.connection.online) this.sendSettings();
  }

  private cloudKnows: ReadonlySet<string> = new Set();
  private heldTurns: () => string[] = () => [];

  /** Has each `hello` name the turns this node has, the newest last. */
  holdTurns(get: () => string[]): void {
    this.heldTurns = get;
  }

  private holding(): { turns?: string[] } {
    const turns = this.heldTurns().slice(-MAX_HELD_TURNS);
    return turns.length ? { turns } : {};
  }

  /** Whether the cloud, as it last said, understands something this version's messages added. */
  cloudCan(capability: string): boolean {
    return this.cloudKnows.has(capability);
  }

  /** Tells the web which MCP servers the operator's own CLI has; a change only. */
  noteCliServers(report: CliServersReport): void {
    if (Bun.deepEquals(report, this.cliServers)) return;
    this.cliServers = report;
    if (this.connection.online) this.sendCliServers();
  }

  private sendCliServers(): void {
    if (!this.cliServers) return;
    const { problem, servers, ...rest } = this.cliServers;
    const whole = this.cloudCan(CLI_CONNECTORS);
    // A cloud from before takes no more, and would read an empty list as none.
    if (!whole && problem && !servers.length) return;
    this.send({
      v: PROTOCOL_MAJOR,
      type: "mcp.state",
      ...rest,
      servers: servers.slice(0, whole ? MAX_CLI_SERVERS : CLI_SERVERS_BEFORE),
      ...(whole && problem ? { problem } : {}),
    });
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

  /** Looks at what the node costs now, and what it is short of. */
  async look(): Promise<void> {
    const runtime = await this.runtime?.().catch(() => undefined);
    if (runtime) this.noteRuntime(runtime);
  }

  /** Kept for `devpit-node status`; written only when it would read differently there. */
  private noteRuntime(runtime: NodeRuntime): void {
    const before = this.lastRuntime;
    const coarse = ({ memoryBytes, cpuPercent, loopDelayMs, ...told }: NodeRuntime) =>
      JSON.stringify([
        Math.round(memoryBytes / 2 ** 23),
        Math.round(cpuPercent),
        Math.round(loopDelayMs.p99 / 10),
        told.sessionsByState,
        told.queue,
        told.pressure,
      ]);
    if (before && coarse(before) === coarse(runtime)) return;
    this.lastRuntime = runtime;
    if (this.written) this.persistState(this.lastState);
  }

  private capabilities(): string[] {
    const caps: string[] = ["mcp", "session.resume", "session.idle_close", "session.keep_open"];
    for (const [capability, when] of this.features) if (when()) caps.push(capability);
    if (this.detected.tmux.installed) caps.push("tmux");
    for (const cli of this.detected.clis) if (cli.installed) caps.push(cli.name);
    return caps;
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
