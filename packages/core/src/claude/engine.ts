import {
  CliMissing,
  type Engine,
  type EngineLaunch,
  type EngineProcess,
  type Kept,
  type Refresh,
  type Spawn,
} from "../engine.ts";
import { Readings } from "../memory/cloud.ts";
import {
  agentRunArgs,
  claudeTurnArgs,
  FINDER,
  headlessEnv,
  NO_WAIT,
  nanobotArgs,
  turnEnv,
} from "./args.ts";
import { Connectors } from "./connectors.ts";
import { loginRefused } from "./login-refused.ts";
import { withoutMentions } from "./mentions.ts";
import { claudeMissing } from "./missing.ts";
import { type ClaudeProfiles, loginFor } from "./profiles.ts";
import type { CliServers } from "./servers.ts";
import { lines, parseStreamLine } from "./stream.ts";
import { compact, justCompacted, type ToolRefresh } from "./tool-refresh.ts";
import { conversationFile } from "./transcripts.ts";

type Env = Record<string, string | undefined>;

/** How much of the CLI's stderr is kept for the log. */
const STDERR_TAIL = 4096;
/** A child of the CLI may keep its output open after it exits: reading stops this long after. */
const DRAIN_MS = 500;

/** The last bytes of a stream, read as they come, so a chatty CLI cannot fill memory. */
async function lastBytes(stream: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.length;
    while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= max)
      size -= chunks.shift()?.length ?? 0;
  }
  return new TextDecoder().decode(Buffer.concat(chunks)).slice(-max);
}

function commandOf(bin: string, launch: EngineLaunch): string[] {
  const { configPath, promptPath, settingsPath } = launch;
  const settings = settingsPath ? { settingsPath } : {};
  switch (launch.kind) {
    case "turn":
      return claudeTurnArgs({
        bin,
        configPath,
        promptPath,
        ...settings,
        strict: launch.strict,
        allowedServers: launch.servers,
        reads: launch.reads,
        sources: launch.sources,
        ...(launch.model ? { model: launch.model } : {}),
        ...(launch.resume ? { resume: launch.resume } : {}),
      });
    case "bare":
      return nanobotArgs({
        bin,
        model: launch.model,
        mcpPath: configPath,
        promptPath,
        ...(launch.tools && settingsPath ? { tools: { names: launch.tools, settingsPath } } : {}),
      });
    case "agent_run":
      return agentRunArgs({
        bin,
        model: launch.model,
        configPath,
        promptPath,
        ...settings,
        servers: launch.servers,
        ...(launch.exactTools ? { exactTools: launch.exactTools } : {}),
        builtIn: launch.builtIn,
      });
  }
}

/** Claude Code, headless: `claude -p` with stream-json both ways (ADR-0004, ADR-0013). */
export class ClaudeEngine implements Engine {
  readonly id = "claude";
  readonly name = "Claude Code";
  readonly capabilities = {
    resume: true,
    interrupt: false,
    compact: true,
    asksPermission: false,
    folderLimit: "no_file_tools",
    ownServers: true,
    turnTools: [FINDER],
    reportsUsage: true,
  } as const;
  private readonly readings = new Readings();

  constructor(
    private readonly options: {
      bin: () => string | undefined;
      /** The node's own environment, read at each use. */
      env?: () => Env | undefined;
      profiles?: Pick<ClaudeProfiles, "choose"> | undefined;
      cliServers?: Pick<CliServers, "known"> | undefined;
      /** Without it, a conversation that goes on keeps the tools it knew. */
      toolRefresh?: ToolRefresh | undefined;
    },
  ) {}

  installed(): boolean {
    return this.options.bin() !== undefined;
  }

  missing(): string {
    return claudeMissing();
  }

  async refused(env?: Env) {
    const bin = this.options.bin();
    if (!bin) return { code: "cli_missing", message: this.missing() };
    return loginRefused(bin, headlessEnv(env ?? this.options.env?.()));
  }

  login(profiles?: string[]) {
    const { env, profiles: known, cliServers } = this.options;
    return loginFor(profiles, { profiles: known, cliServers, env: env?.() });
  }

  async open(
    launch: EngineLaunch,
    spawn: Spawn,
    { heard, keepErrors = false }: Parameters<Engine["open"]>[2] = {},
  ): Promise<EngineProcess> {
    const bin = this.options.bin();
    if (!bin) throw new CliMissing(this.missing());
    const turn = launch.kind === "turn";
    const proc = await spawn(commandOf(bin, launch), {
      ...(turn
        ? { ...turnEnv(launch.env), ...(launch.ownServers ? NO_WAIT : {}) }
        : {
            ...headlessEnv(launch.kind === "bare" ? this.options.env?.() : launch.env),
            // No file is attached to what a run reads, whatever an item names.
            CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
          }),
    });
    // Read even when not kept, so the CLI never waits on it.
    const errors = keepErrors
      ? lastBytes(proc.stderr, STDERR_TAIL).catch(() => "")
      : proc.stderr.pipeTo(new WritableStream()).then(
          () => "",
          () => "",
        );
    const drained = new AbortController();
    proc.exited.then(() => setTimeout(() => drained.abort(), DRAIN_MS));
    // One that ended meanwhile says so by its end; unheard, the failed write would end the node.
    const write = (line: string) => {
      Promise.resolve(proc.stdin.write(line)).catch(() => {});
      Promise.resolve(proc.stdin.flush()).catch(() => {});
    };
    const servers = turn && launch.ownServers && !launch.strict ? new Connectors(write) : undefined;
    async function* items() {
      for await (const line of lines(proc.stdout, drained.signal)) {
        heard?.();
        if (!servers?.hear(line)) yield* parseStreamLine(line);
      }
    }
    return {
      ...(servers ? { servers } : {}),
      say(text, images = []) {
        const content = [{ type: "text", text: turn ? withoutMentions(text) : text }, ...images];
        write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
      },
      hangUp: async () => {
        await Promise.resolve(proc.stdin.end()).catch(() => {});
      },
      items: items(),
      errors: () => Promise.race([errors, Bun.sleep(DRAIN_MS).then(() => "")]),
      kill: () => proc.kill(),
      exited: proc.exited,
    };
  }

  async readOutside(configDir: string, id: string, apart?: boolean): Promise<boolean | undefined> {
    const file = await conversationFile(configDir, id, apart).catch(() => undefined);
    return file ? this.readings.outside(file) : undefined;
  }

  async refresh(
    { offered, limit, waited, stopped, tried, ...kept }: Kept & Refresh,
    spawn: Spawn,
  ): Promise<boolean> {
    const { toolRefresh } = this.options;
    const bin = this.options.bin();
    const transcript =
      toolRefresh &&
      (await conversationFile(kept.configDir, kept.id, kept.apart).catch(() => undefined));
    if (!toolRefresh || !bin || !transcript) return false;
    const renewed = await toolRefresh.renew({
      ...this.compaction(bin, kept, spawn),
      transcript,
      offered,
      limit,
      ...(waited ? { waited } : {}),
      ...(stopped ? { stopped } : {}),
      ...(tried ? { tried } : {}),
    });
    return renewed || justCompacted(transcript);
  }

  async compact(kept: Kept, spawn: Spawn): Promise<boolean> {
    const bin = this.options.bin();
    return bin ? compact(this.compaction(bin, kept, spawn)) : false;
  }

  private compaction(bin: string, { id, env, sources, model }: Kept, spawn: Spawn) {
    return {
      conversation: id,
      bin,
      sources,
      model,
      spawn: (cmd: string[]) => spawn(cmd, turnEnv(env)),
    };
  }
}
