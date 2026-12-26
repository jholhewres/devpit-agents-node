import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULT_PROFILE } from "@devpit/protocol";
import { ioOf } from "../cli-output.ts";
import { withoutKey } from "../codex/problem.ts";
import {
  CliLoginMissing,
  CliMissing,
  type Engine,
  type EngineLaunch,
  type EngineLogin,
  type EngineProcess,
  ModelMissing,
  ProfileUnavailable,
  type Spawn,
  type StreamItem,
} from "../engine.ts";
import { writePrivateFile } from "../files.ts";
import type { Logger } from "../logger.ts";
import { type McpConfig, McpConfigError } from "../mcp/config.ts";
import type { CliPolicy } from "./closed-in.ts";
import { AcpConversation } from "./conversation.ts";
import { type AcpManifest, remoteServers } from "./manifest.ts";

/** How long a CLI has to ask the devpit MCP for its tools. */
const REACH_MS = 20_000;
/** What of the node's own environment says nothing of the person but their language. */
const KEPT = /^(?:LANG|LANGUAGE|LC_[A-Z]+|TZ)$/;

/** The most Linux takes in one variable, with its name and its end. */
const MAX_ENV = 128 * 1024;

/**
 * Any CLI that speaks the Agent Client Protocol (ADR-0016), by its manifest: closed in by
 * the kernel, in a folder of the agent's own, with one key and the servers it is given.
 */
export class AcpEngine implements Engine {
  readonly capabilities = {
    resume: true,
    interrupt: false,
    compact: false,
    asksPermission: false,
    folderLimit: "sandbox",
    ownServers: false,
    turnTools: [],
    webSearch: false,
    resumesAnywhere: false,
    secretAddresses: false,
    reportsUsage: true,
  } as const;

  constructor(
    private readonly manifest: AcpManifest,
    private readonly options: {
      /** Its program, when it is one the node can hold and this computer can close it in. */
      bin: () => string | undefined;
      /** `devpit-node closed-cli`. */
      closeIn: string[];
      /** A secret kept on this computer, read at each use. */
      secret: (name: string) => Promise<string | undefined>;
      /** Whether the process that holds `token` asked the devpit MCP for its tools. */
      listed: (token: string) => boolean;
      env?: () => Record<string, string | undefined> | undefined;
      version: string;
      logger?: Logger;
      reachMs?: number;
    },
  ) {}

  get id() {
    return this.manifest.id;
  }
  get name() {
    return this.manifest.name;
  }

  installed(): boolean {
    return this.options.bin() !== undefined;
  }

  missing(): string {
    return `${this.name} ${this.manifest.min} or newer is not on this computer, or this computer cannot close it in. \`devpit-node doctor\` says which.`;
  }

  async refused() {
    return { code: "cli_login", message: `${this.name} had no key to answer with.` };
  }

  async login(profiles?: string[]): Promise<EngineLogin> {
    if (profiles?.length && !profiles.includes(DEFAULT_PROFILE))
      throw new ProfileUnavailable(`${this.name} has no profiles on this node.`);
    const env = Object.entries(this.options.env?.() ?? process.env).filter(([k]) => KEPT.test(k));
    return {
      // Its conversations are in the agent's own folder: this only tells them from another CLI's.
      configDir: this.id,
      env: { ...Object.fromEntries(env), PATH: "/usr/local/bin:/usr/bin:/bin" },
    };
  }

  async open(
    launch: EngineLaunch,
    spawn: Spawn,
    { heard, keepErrors = false }: Parameters<Engine["open"]>[2] = {},
  ): Promise<EngineProcess> {
    const bin = this.options.bin();
    if (!bin) throw new CliMissing(this.missing());
    if (launch.kind !== "turn" || !launch.home)
      throw new CliMissing(`${this.name} runs agents' turns alone on this node.`);
    const { manifest } = this;
    const { model } = launch;
    const provider = model && manifest.providerOf(model);
    if (!model || !provider) throw new ModelMissing(this.name);
    const secret = manifest.keyOf(provider);
    const key = await this.options.secret(secret);
    if (!key)
      throw new CliLoginMissing(
        `${this.name} needs your own API key for ${provider} on this computer. To keep one, run: devpit-node secrets set ${secret}`,
      );
    const given = JSON.parse(await readFile(launch.configPath, "utf8")) as McpConfig;
    const remote = remoteServers(given.mcpServers);
    if ("local" in remote)
      throw new McpConfigError(
        `The MCP server ${remote.local} is a program of this computer's, which ${this.name} may not start. Take it off this agent, or run the agent on Claude Code.`,
        "mcp_not_allowed",
      );
    const home = join(launch.home, manifest.id);
    await mkdir(home, { recursive: true, mode: 0o700 });
    // Not in its folder: it may not read what holds it.
    const policy = join(dirname(launch.configPath), "closed.json");
    await writePrivateFile(policy, JSON.stringify({ own: home, program: bin } satisfies CliPolicy));
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(launch.env))
      if (value !== undefined) env[name] = value;
    const settings = manifest.env({
      prompt: await readFile(launch.promptPath, "utf8"),
      model,
      provider,
      key,
      servers: remote.servers,
    });
    if (
      Object.entries(settings).some(
        ([name, value]) => Buffer.byteLength(`${name}=${value}`) >= MAX_ENV,
      )
    )
      throw new McpConfigError(
        `What this agent is told and its MCP servers are more than ${this.name} takes at once. Shorten its instructions, or take servers off it.`,
        "mcp_not_allowed",
      );
    const proc = await spawn([...this.options.closeIn, policy, ...manifest.args], {
      ...env,
      ...settings,
    });
    const io = ioOf(proc, { keepErrors, ...(heard ? { heard } : {}) });
    const pushed: StreamItem[] = [];
    let wake = () => {};
    const token = remote.servers.devpit?.headers.Authorization?.replace(/^Bearer /, "") ?? "";
    const conversation = new AcpConversation(io, {
      manifest,
      version: this.options.version,
      cwd: join(home, "work"),
      model,
      servers: Object.keys(remote.servers),
      ...(launch.resume ? { resume: launch.resume } : {}),
      reached: async () => {
        const until = Date.now() + (this.options.reachMs ?? REACH_MS);
        while (!this.options.listed(token) && Date.now() < until) await Bun.sleep(50);
        return this.options.listed(token);
      },
      push: (items) => {
        pushed.push(...items);
        wake();
      },
      failed: (wrote) =>
        this.options.logger?.warn("the CLI told of an error", {
          cli: this.id,
          wrote: withoutKey(wrote.slice(0, 8000), key).slice(0, 1000),
        }),
    });
    async function* items() {
      const lines = io.lines[Symbol.asyncIterator]();
      let line = lines.next();
      for (;;) {
        yield* pushed.splice(0);
        const woken = new Promise<undefined>((done) => {
          wake = () => done(undefined);
        });
        // What was pushed before it could be woken.
        if (pushed.length) continue;
        const next = await Promise.race([line, woken]);
        if (!next) continue;
        if (next.done) break;
        line = lines.next();
        yield* conversation.take(next.value);
      }
      yield* pushed.splice(0);
    }
    return {
      say: (text, blocks) => conversation.say(text, blocks),
      hangUp: () => conversation.hangUp(),
      items: items(),
      errors: async () => withoutKey(await io.errors(), key),
      kill: () => proc.kill(),
      exited: proc.exited,
    };
  }

  /** What it keeps is its own format: the node's own marks say what read from outside. */
  readOutside = async () => undefined;
  /** A conversation that goes on is given the tools as they are now. */
  refresh = async () => false;
  compact = async () => false;
}
