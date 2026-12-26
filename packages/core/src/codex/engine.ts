import { mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_PROFILE } from "@devpit/protocol";
import { ioOf } from "../cli-output.ts";
import {
  CliLoginMissing,
  CliMissing,
  type Engine,
  type EngineLaunch,
  type EngineLogin,
  type EngineProcess,
  ModelUnknown,
  ProfileUnavailable,
  type Spawn,
} from "../engine.ts";
import { childEnv } from "../env.ts";
import { exec } from "../exec.ts";
import { writePrivateFile } from "../files.ts";
import type { Logger } from "../logger.ts";
import type { McpConfig } from "../mcp/config.ts";
import { type Allowed, codexConfig, codexServers, KEY_VAR, plainModels } from "./config.ts";
import { Conversation } from "./conversation.ts";
import { loggedOf, withoutKey } from "./problem.ts";

type Env = Record<string, string | undefined>;
type Models = NonNullable<ReturnType<typeof plainModels>>;

/** What would pick another account, address or folder than the node's. */
const FOREIGN = /^(OPENAI_|CODEX_|AZURE_OPENAI_)/;

const allowed = (launch: EngineLaunch): Allowed => {
  switch (launch.kind) {
    case "turn":
      return { whole: launch.servers, named: [] };
    case "bare":
      return { whole: [], named: launch.tools ?? [] };
    case "agent_run":
      return { whole: launch.servers, named: launch.exactTools ?? [] };
  }
};

/**
 * Codex, through its app-server (ADR-0013), in a folder of the node's own and with
 * the person's own API key: never the login of the Codex they use themselves.
 */
export class CodexEngine implements Engine {
  readonly id = "codex";
  readonly name = "Codex";
  readonly capabilities = {
    resume: true,
    interrupt: false,
    compact: false,
    asksPermission: false,
    folderLimit: "no_file_tools",
    ownServers: false,
    turnTools: [],
    webSearch: false,
    reportsUsage: true,
    resumesAnywhere: true,
    secretAddresses: false,
  } as const;

  /** The models of the program last looked at. */
  private known: { of: string; models: Promise<Models> } | undefined;

  constructor(
    private readonly options: {
      bin: () => string | undefined;
      /** The node's own folder for it: its settings and its conversations. */
      home: string;
      /** The person's API key, read at each use. */
      key: () => Promise<string | undefined>;
      env?: () => Env | undefined;
      version: string;
      logger?: Logger;
      /** Where the API is, when not at OpenAI. */
      baseUrl?: string;
    },
  ) {}

  installed(): boolean {
    return this.options.bin() !== undefined;
  }

  missing(): string {
    return `${this.name} is not installed on this node.`;
  }

  async refused() {
    const { code, message } = new CliLoginMissing();
    return { code, message };
  }

  async login(profiles?: string[]): Promise<EngineLogin> {
    if (profiles?.length && !profiles.includes(DEFAULT_PROFILE))
      throw new ProfileUnavailable("Codex has no profiles on this node.");
    const key = await this.options.key();
    if (!key) throw new CliLoginMissing();
    const { home } = this.options;
    const own = Object.entries(childEnv(this.options.env?.())).filter(([k]) => !FOREIGN.test(k));
    return {
      configDir: home,
      env: {
        ...Object.fromEntries(own),
        // Its own home too: skills and settings of the person's are found there.
        HOME: home,
        CODEX_HOME: home,
        // What it writes as errors may hold the address of a server.
        RUST_LOG: "off",
        [KEY_VAR]: key,
      },
    };
  }

  async open(
    launch: EngineLaunch,
    spawn: Spawn,
    { heard, keepErrors = false }: Parameters<Engine["open"]>[2] = {},
  ): Promise<EngineProcess> {
    const bin = this.options.bin();
    if (!bin) throw new CliMissing(this.missing());
    const env = launch.kind === "bare" ? (await this.login()).env : launch.env;
    const { home, baseUrl, version } = this.options;
    await mkdir(home, { recursive: true, mode: 0o700 });
    const place = { models: join(home, "models.json"), baseUrl };
    await writePrivateFile(join(home, "config.toml"), codexConfig(place));
    const { names, text } = await this.models(bin, env);
    await writePrivateFile(place.models, text);
    // One it does not know would come with tools the node took from the others.
    if (launch.model && !names.includes(launch.model)) throw new ModelUnknown(launch.model);
    const given = JSON.parse(await readFile(launch.configPath, "utf8")) as McpConfig;
    const personHome = (this.options.env?.() ?? process.env).HOME;
    const params = {
      approvalPolicy: "never",
      // Over its input: a command line, with the tokens in it, can be read by others.
      config: { mcp_servers: codexServers(given, allowed(launch), personHome) },
      baseInstructions: await readFile(launch.promptPath, "utf8"),
      ...(launch.model ? { model: launch.model } : {}),
      ...(launch.kind === "turn" ? {} : { ephemeral: true }),
    };
    const set = Object.entries(env).filter(
      (each): each is [string, string] => each[1] !== undefined,
    );
    const proc = await spawn([bin, "app-server"], Object.fromEntries(set));
    const io = ioOf(proc, { keepErrors, ...(heard ? { heard } : {}) });
    const resume = launch.kind === "turn" ? launch.resume : undefined;
    const conversation = new Conversation(io, {
      version,
      params,
      place,
      models: names,
      servers: Object.keys(given.mcpServers),
      failed: ({ type, status }, wrote) =>
        this.options.logger?.warn("Codex ended a turn with an error", {
          type,
          status,
          ...loggedOf(wrote, env[KEY_VAR], launch.kind === "turn" && launch.quiet?.()),
        }),
      ...(resume ? { resume } : {}),
    });
    async function* items() {
      for await (const line of io.lines) yield* conversation.take(line);
    }
    return {
      say: (text, blocks) => conversation.say(text, blocks),
      hangUp: () => conversation.hangUp(),
      items: items(),
      errors: async () => withoutKey(await io.errors(), env[KEY_VAR]),
      kill: () => proc.kill(),
      exited: proc.exited,
    };
  }

  /** The models of this program, asked once for each version of it. */
  private async models(bin: string, env: Env): Promise<Models> {
    const { ino, mtimeMs, size } = await stat(bin);
    const of = JSON.stringify([bin, ino, mtimeMs, size]);
    if (this.known?.of !== of) {
      const models = (async () => {
        const { code, stdout } = await exec([bin, "debug", "models", "--bundled"], {
          env: { ...env, [KEY_VAR]: undefined },
          timeoutMs: 20_000,
          maxBytes: 16 * 1024 * 1024,
        });
        const plain = code === 0 ? plainModels(stdout) : undefined;
        if (!plain) throw new Error("Codex did not list its models");
        return plain;
      })();
      const known = { of, models };
      this.known = known;
      models.catch(() => {
        if (this.known === known) this.known = undefined;
      });
    }
    return (this.known as { models: Promise<Models> }).models;
  }

  /** What it keeps is its own format: the node's own marks say what read from outside. */
  readOutside = async () => undefined;
  /** A conversation that goes on is given the tools as they are now. */
  refresh = async () => false;
  compact = async () => false;
}
