import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type ErrorInfo, PROTOCOL_MAJOR, type TurnEvent, type TurnStart } from "@devpit/protocol";
import { turnInput, turnSystemPrompt } from "./claude/prompts.ts";
import { lines, parseStreamLine, type StreamResult } from "./claude/stream.ts";
import { type Logger, silentLogger } from "./logger.ts";
import { McpConfigError } from "./mcp/config.ts";
import { type PreparedMcp, prepareMcp } from "./mcp/launch.ts";
import type { McpServer, ProcessIdentity } from "./mcp/server.ts";
import type { DevpitNode } from "./node.ts";
import type { SecretStore } from "./secrets.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** How long text deltas are joined before one turn.event carries them. */
const DELTA_FLUSH_MS = 100;
/** The protocol's ceiling for one text_delta. */
const MAX_DELTA = 64_000;

/** Environment a CLI process inherits, minus what would make it think it runs inside another. */
export function childEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key === "CLAUDECODE" || key === "CLAUDE_CODE_ENTRYPOINT") continue;
    if (key.startsWith("DEVPIT_NODE_")) continue;
    out[key] = value;
  }
  return out;
}

export type TurnsOptions = {
  node: DevpitNode;
  mcp: McpServer;
  secrets: SecretStore;
  agentsDir: string;
  accountId: string;
  nodeId: string;
  claudeBin: () => string | undefined;
  /** Memory text for the system prompt (ADR-0008); absent when memory is off. */
  memory?: (identity: ProcessIdentity, query: string) => Promise<string | undefined>;
  logger?: Logger;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
};

type Running = {
  agentId: string;
  proc?: ReturnType<typeof Bun.spawn>;
  cancelled: boolean;
  timedOut: boolean;
  /** The connection it started on dropped: the cloud has failed it, so nothing more is sent. */
  lost?: boolean;
};

/** Builds the headless CLI command for a turn. Input goes on stdin, never through a shell. */
export function claudeTurnArgs(input: {
  bin: string;
  configPath: string;
  strict: boolean;
  allowedServers: string[];
  systemPrompt: string;
  model?: string;
  resume?: string;
}): string[] {
  const args = [
    input.bin,
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--mcp-config",
    input.configPath,
    ...(input.strict ? ["--strict-mcp-config"] : []),
    "--setting-sources",
    "project,local",
    "--permission-mode",
    "dontAsk",
    "--allowedTools",
    input.allowedServers.map((s) => `mcp__${s}`).join(","),
    "--append-system-prompt",
    input.systemPrompt,
  ];
  if (input.model) args.push("--model", input.model);
  if (input.resume) args.push("--resume", input.resume);
  return args;
}

/** Agent turns (N2.1, N2.3): one headless CLI process per turn, in the agent's home. */
export class Turns {
  private running = new Map<string, Running>();
  private agents = new Set<string>();
  private readonly log: Logger;

  constructor(private readonly options: TurnsOptions) {
    this.log = options.logger ?? silentLogger;
    options.node.on("turn.start", (m) => this.start(m));
    options.node.on("turn.cancel", (m) => this.cancel(m.turnId));
    options.node.count("turns", () => this.running.size);
    // A turn belongs to the connection it started on: when that drops, the cloud
    // fails it as node_lost, so its CLI is stopped and nothing more is sent about it.
    options.node.onDisconnect(() => this.loseAll());
  }

  get count(): number {
    return this.running.size;
  }

  private done(
    turnId: string,
    status: "ok" | "error" | "cancelled",
    started: number,
    extra: Partial<StreamResult> & { error?: ErrorInfo } = {},
  ) {
    if (this.running.get(turnId)?.lost) return;
    const durationMs = Math.max(0, Date.now() - started);
    this.log.info("turn ended", {
      turnId,
      status,
      durationMs,
      ...(extra.error ? { error: extra.error.code } : {}),
    });
    this.options.node.send({
      v: PROTOCOL_MAJOR,
      type: "turn.done",
      turnId,
      status,
      ...(extra.result !== undefined ? { result: extra.result } : {}),
      ...(extra.cliSessionId ? { cliSessionId: extra.cliSessionId } : {}),
      ...(extra.usage ? { usage: extra.usage } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      durationMs,
    });
  }

  async start(message: TurnStart): Promise<void> {
    const started = Date.now();
    const { turnId, agent } = message;
    if (!ID.test(agent.id) || !ID.test(turnId)) {
      this.done(turnId, "error", started, {
        error: { code: "invalid_id", message: "Invalid agent or turn id." },
      });
      return;
    }
    if (this.running.has(turnId)) return;
    if (this.agents.has(agent.id)) {
      this.done(turnId, "error", started, {
        error: { code: "busy", message: "This agent is already in a turn." },
      });
      return;
    }
    if (this.running.size >= this.options.node.settings.limits.maxTurns) {
      this.done(turnId, "error", started, {
        error: { code: "limit", message: "The node is running its maximum number of turns." },
      });
      return;
    }
    if (agent.cli !== "claude") {
      this.done(turnId, "error", started, {
        error: {
          code: "cli_unsupported",
          message: `${agent.cli} is not supported on this node yet.`,
        },
      });
      return;
    }
    const bin = this.options.claudeBin();
    if (!bin) {
      this.done(turnId, "error", started, {
        error: { code: "cli_missing", message: "Claude Code is not installed on this node." },
      });
      return;
    }

    const running: Running = { agentId: agent.id, cancelled: false, timedOut: false };
    this.running.set(turnId, running);
    this.log.info("turn started", { turnId, agentId: agent.id });
    this.agents.add(agent.id);
    let prepared: PreparedMcp | undefined;
    // turn.done goes out last, once the agent is free for its next turn.
    let finish: (() => void) | undefined;
    try {
      const dir = join(this.options.agentsDir, agent.id);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const identity: ProcessIdentity = {
        category: agent.type,
        accountId: this.options.accountId,
        agentId: agent.id,
        turnId,
        ...(message.taskId ? { taskId: message.taskId } : {}),
        ...(message.project ? { projectId: message.project.id } : {}),
        ...(message.company ? { companyId: message.company.id } : {}),
      };
      prepared = await prepareMcp({
        mcp: this.options.mcp,
        identity,
        profile: message.mcp,
        secrets: this.options.secrets,
        nodeId: this.options.nodeId,
        dir,
        root: this.options.agentsDir,
        logger: this.log,
      });
      const memory = await this.options
        .memory?.(identity, message.input.text)
        .catch(() => undefined);
      const cmd = claudeTurnArgs({
        bin,
        configPath: prepared.configPath,
        strict: prepared.strict,
        allowedServers: prepared.servers,
        systemPrompt: turnSystemPrompt(message, memory),
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.cliSessionId ? { resume: agent.cliSessionId } : {}),
      });
      if (running.cancelled) {
        finish = () => this.done(turnId, "cancelled", started);
        return;
      }
      const proc = Bun.spawn(cmd, {
        cwd: dir,
        env: childEnv(this.options.env),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      running.proc = proc;
      const timer = setTimeout(
        () => {
          running.timedOut = true;
          this.kill(running);
        },
        this.options.timeoutMs ?? 30 * 60_000,
      );

      const user = {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: turnInput(message.input) }] },
      };
      proc.stdin.write(`${JSON.stringify(user)}\n`);
      await proc.stdin.end();

      let seq = 0;
      const sendEvent = (event: TurnEvent) => {
        if (running.lost) return;
        this.options.node.send({
          v: PROTOCOL_MAJOR,
          type: "turn.event",
          turnId,
          seq: seq++,
          event,
        });
      };
      // Text deltas arrive many per second: join them and send at most one per
      // DELTA_FLUSH_MS, so a long answer cannot flood the cloud's queue.
      let delta = "";
      let deltaTimer: ReturnType<typeof setTimeout> | undefined;
      const flushDelta = () => {
        if (deltaTimer) clearTimeout(deltaTimer);
        deltaTimer = undefined;
        if (delta) sendEvent({ kind: "text_delta", text: delta });
        delta = "";
      };
      let result: StreamResult | undefined;
      const stderr = new Response(proc.stderr).text();
      // A child of the CLI may keep stdout open after the CLI exits: stop reading shortly after.
      const drained = new AbortController();
      proc.exited.then(() => setTimeout(() => drained.abort(), 500));
      for await (const line of lines(proc.stdout, drained.signal)) {
        for (const item of parseStreamLine(line)) {
          if (item.kind === "event" && item.event.kind === "text_delta") {
            if (delta.length + item.event.text.length > MAX_DELTA) flushDelta();
            delta += item.event.text;
            deltaTimer ??= setTimeout(flushDelta, DELTA_FLUSH_MS);
          } else if (item.kind === "event") {
            flushDelta();
            sendEvent(item.event);
          } else if (item.kind === "result") {
            result = item.result;
          } else if (item.kind === "mcp") {
            const devpit = item.servers.find((s) => s.name === "devpit");
            if (!devpit || devpit.status === "failed") {
              this.log.error("the CLI did not connect to the devpit MCP", {
                turnId,
                status: devpit?.status ?? "absent",
              });
              result = {
                ok: false,
                errorMessage: "The CLI could not connect to the devpit Agents MCP.",
              };
              this.kill(running);
            }
          }
        }
      }
      flushDelta();
      const code = await proc.exited;
      clearTimeout(timer);
      const tail = (await Promise.race([stderr, Bun.sleep(500).then(() => "")])).slice(-2000);
      if (running.cancelled) {
        finish = () => this.done(turnId, "cancelled", started, result ?? {});
      } else if (running.timedOut) {
        finish = () =>
          this.done(turnId, "error", started, {
            error: { code: "timeout", message: "The turn took too long and was stopped." },
          });
      } else if (result?.ok) {
        finish = () => this.done(turnId, "ok", started, result);
      } else {
        if (tail) this.log.debug("CLI stderr", { turnId, tail });
        finish = () =>
          this.done(turnId, "error", started, {
            ...(result ?? {}),
            error: {
              code: "cli_error",
              message: result?.errorMessage ?? `The CLI exited with code ${code}.`,
            },
          });
      }
    } catch (error) {
      const code = error instanceof McpConfigError ? error.code : "node_error";
      const text =
        error instanceof McpConfigError ? error.message : "The node could not start the turn.";
      if (!(error instanceof McpConfigError))
        this.log.error("turn failed", { turnId, error: (error as Error).message });
      finish = () => this.done(turnId, "error", started, { error: { code, message: text } });
    } finally {
      // The config holds resolved secrets: it lives only as long as the turn.
      await prepared?.dispose().catch(() => {});
      finish?.();
      this.running.delete(turnId);
      this.agents.delete(agent.id);
    }
  }

  cancel(turnId: string): void {
    const running = this.running.get(turnId);
    if (!running) return;
    running.cancelled = true;
    this.kill(running);
  }

  private loseAll(): void {
    for (const [turnId, running] of this.running) {
      this.log.warn("connection lost: stopping a running turn", { turnId });
      running.lost = true;
      this.kill(running);
    }
  }

  stopAll(): void {
    for (const running of this.running.values()) {
      running.cancelled = true;
      this.kill(running);
    }
  }

  private kill(running: Running): void {
    const proc = running.proc;
    if (!proc || proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
    }, 5000).unref();
  }
}
