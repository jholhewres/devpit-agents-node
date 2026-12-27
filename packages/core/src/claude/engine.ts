import { ioOf } from "../cli-output.ts";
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
import { checkProgram, killRun, programIn } from "./commands.ts";
import { Connectors } from "./connectors.ts";
import { loginRefused } from "./login-refused.ts";
import { withoutMentions } from "./mentions.ts";
import { claudeMissing } from "./missing.ts";
import { type ClaudeProfiles, loginFor } from "./profiles.ts";
import type { CliServers } from "./servers.ts";
import { parseStreamLine } from "./stream.ts";
import { compact, justCompacted, type ToolRefresh } from "./tool-refresh.ts";
import { conversationFile } from "./transcripts.ts";

type Env = Record<string, string | undefined>;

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
        ...(launch.model ? { model: launch.model } : {}),
        mcpPath: configPath,
        promptPath,
        ...(launch.tools && settingsPath ? { tools: { names: launch.tools, settingsPath } } : {}),
      });
    case "agent_run":
      return agentRunArgs({
        bin,
        ...(launch.model ? { model: launch.model } : {}),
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
    webSearch: true,
    resumesAnywhere: false,
    secretAddresses: true,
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
    const own = headlessEnv(env ?? this.options.env?.());
    return loginRefused(programIn(own, bin), own);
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
    const env = launch.kind === "bare" ? this.options.env?.() : launch.env;
    await checkProgram(env);
    const proc = await spawn(commandOf(programIn(env, bin), launch), {
      ...(turn
        ? { ...turnEnv(launch.env), ...(launch.ownServers ? NO_WAIT : {}) }
        : {
            ...headlessEnv(env),
            // No file is attached to what a run reads, whatever an item names.
            CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
          }),
    });
    const io = ioOf(proc, { keepErrors, ...(heard ? { heard } : {}) });
    const servers =
      turn && launch.ownServers && !launch.strict ? new Connectors(io.write) : undefined;
    async function* items() {
      for await (const line of io.lines) if (!servers?.hear(line)) yield* parseStreamLine(line);
    }
    return {
      ...(servers ? { servers } : {}),
      say(text, blocks = []) {
        const content = [{ type: "text", text: turn ? withoutMentions(text) : text }, ...blocks];
        io.write({ type: "user", message: { role: "user", content } });
      },
      hangUp: io.end,
      items: items(),
      errors: io.errors,
      kill: () => killRun(proc),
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
      bin: programIn(env, bin),
      sources,
      model,
      spawn: (cmd: string[]) => spawn(cmd, turnEnv(env)),
    };
  }
}
