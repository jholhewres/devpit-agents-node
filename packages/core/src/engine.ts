import type { ErrorInfo, TurnEvent, TurnStart } from "@devpit/protocol";
import type { Connectors } from "./claude/connectors.ts";
import type { CliServers } from "./claude/servers.ts";
import type { OfferedTool } from "./mcp/server.ts";
import type { SourceChoice } from "./sessions/sources.ts";
import type { InputBlock } from "./turn-images.ts";

type Env = Record<string, string | undefined>;

/** The tokens a CLI told of, by how they were read; a kind it did not tell is left out. */
export type Counted = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Of `cacheWrite`, what lasts five minutes and what lasts an hour, as far as the CLI tells them apart. */
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  output?: number;
};

export type StreamResult = {
  ok: boolean;
  result?: string;
  cliSessionId?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  /** Input read for the first time and put in the CLI's cache; not in `usage`. */
  cachedTokens?: number;
  /** Every token of the run, by how it was read; only for the node's own log. */
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  /** By model, all that its process used so far, this answer and those before it. */
  models?: Record<string, Counted>;
  errorMessage?: string;
  /** Why the node stopped the CLI, when it did: the cloud says it in the operator's language. */
  errorCode?:
    | "cli_not_isolated"
    | "cli_extra_mcp"
    | "cli_no_devpit_mcp"
    | "cli_login"
    | "model_unknown";
  /** The CLI found no conversation with the id it was asked to resume. */
  conversationMissing?: boolean;
  /** Tools it called that nothing let it run. */
  denied?: string[];
  /** The CLI had no login to answer with. */
  noLogin?: boolean;
  /** Its API could not be reached at all: the network, not an answer. */
  unreachable?: boolean;
};

/** What a CLI says, as it comes, in the node's words. */
export type StreamItem =
  | { kind: "event"; event: TurnEvent }
  | { kind: "result"; result: StreamResult }
  | { kind: "mcp"; servers: { name: string; status: string }[] }
  /**
   * What one message of the model's took: what it read for the first time and what
   * it wrote, not what it read again. `context` is all it was given, read again or not.
   * Told again, by the same id, with each part of it. `counted` is the same by how it was
   * read, without `output` where the CLI does not know it yet.
   */
  | {
      kind: "spent";
      id: string;
      tokens: number;
      context?: number;
      counted?: Counted & { model?: string };
    }
  /** The addresses that a search of the CLI's own found, before its `tool_result`. */
  | { kind: "found"; toolUseId: string; urls: string[] }
  /** What the CLI says it started with: its tools and permission mode. */
  | { kind: "setup"; tools?: string[]; permissionMode?: string };

/** What the node may ask of a CLI (ADR-0013): read before it asks, never tried. */
export type Capabilities = {
  /** Goes on with a conversation after its process ended. */
  resume: boolean;
  /** Stops an answer and keeps the process; without it the node ends the process. */
  interrupt: boolean;
  /** Shortens a conversation when told to. */
  compact: boolean;
  /** Asks the node before a tool runs, in a turn. */
  asksPermission: boolean;
  /** What holds a turn to its folder: it has no tool that reads files, or a sandbox. */
  folderLimit: "no_file_tools" | "sandbox";
  /** Has MCP servers of its own, and says how they are when asked. */
  ownServers: boolean;
  /** The tools of its own that a turn may start with: any other ends it. */
  turnTools: readonly string[];
  /** Searches the web, asking the node before each search. */
  webSearch: boolean;
  /** Takes a conversation from any folder: the node must know it as the agent's own. */
  resumesAnywhere: boolean;
  /** Keeps a server's address from the model and the disk, so that it may hold a secret. */
  secretAddresses: boolean;
  /** Tells the tokens each answer took. */
  reportsUsage: boolean;
};

/** The login a process runs with. */
export type EngineLogin = {
  /** The profile's name, when the cloud asked for one. */
  profile?: string;
  /** Where its conversations live: one is never resumed under another. */
  configDir: string;
  env: Env;
  /** What the CLI has of its own under it. */
  cliServers?: Pick<CliServers, "known"> &
    Partial<Pick<CliServers, "addresses" | "last" | "readers">>;
};

export class ProfileUnavailable extends Error {
  readonly code = "cli_profile_unavailable";
}

/** The person gave this computer no key for the CLI. */
export class CliLoginMissing extends Error {
  readonly code = "cli_login";
  constructor(
    message = "Codex needs an OpenAI API key of yours on this computer. To keep one, run: devpit-node secrets set CODEX_API_KEY",
  ) {
    super(message);
  }
}

export class ModelUnknown extends Error {
  readonly code = "model_unknown";
  constructor(model: string) {
    super(`The CLI on this computer does not know the model ${model}. Update it or pick another.`);
  }
}

/** It runs with no model of its own choosing: the person pays for the one they pick. */
export class ModelMissing extends Error {
  readonly code = "no_model";
  constructor(cli: string) {
    super(`Pick a model for ${cli}, as PROVIDER/MODEL: for example openrouter/some-model.`);
  }
}

/** The CLI is not there, or is no longer. */
export class CliMissing extends Error {
  readonly code = "cli_missing";
}

type Files = { configPath: string; promptPath: string; settingsPath?: string };
/** What a process is started for, with the files the node wrote for it. */
export type EngineLaunch =
  /** An agent's turn, in a conversation that is kept. */
  | (Files & {
      kind: "turn";
      /** The login's, always said: left out, another account might pay for it. */
      env: Env;
      strict: boolean;
      servers: string[];
      /** Tools of other servers that only read, which the operator lets run unasked. */
      reads: string[];
      /** Its own servers may come with those it is given. */
      ownServers: boolean;
      sources: SourceChoice;
      model?: string;
      resume?: string;
      /** Whether its conversation may by now hold a document or a page, which an error may repeat. */
      quiet?: () => boolean;
      /** The agent's own folder on this computer, for a CLI that keeps its files apart by agent. */
      home?: string;
    })
  /** A model with a job and, at most, the tools named, on the node's own login: nothing of it is kept. */
  | (Files & { kind: "bare"; model?: string; tools?: string[] })
  /** A NanoBot's run as its agent: nothing of it is kept. */
  | (Files & {
      kind: "agent_run";
      env: Env;
      model?: string;
      servers: string[];
      exactTools?: string[];
      builtIn: string[];
    });

/** Starts a program as the node's own work, written down before it is given anything. */
export type Spawn = (
  cmd: string[],
  env: Record<string, string>,
) => Promise<Bun.Subprocess<"pipe", "pipe", "pipe">>;

export type EngineProcess = {
  /** Says one message to it, with the pictures and PDFs sent along. */
  say(text: string, blocks?: InputBlock[]): void;
  /** How its own servers are; only of a turn that may have them, with the capability. */
  servers?: Connectors;
  /** Nothing more will be said to it. */
  hangUp(): Promise<void>;
  /** What it says, until it ends; read once. */
  items: AsyncIterable<StreamItem>;
  /** The end of what it wrote as errors, once it ended; "" unless `keepErrors`. */
  errors(): Promise<string>;
  /** Only with the capability `interrupt`. */
  interrupt?(): void;
  kill(): void;
  exited: Promise<number>;
};

/** A conversation the CLI keeps, and what it is gone on with. */
export type Kept = {
  id: string;
  configDir: string;
  env: Env;
  sources: SourceChoice;
  model?: string | undefined;
  /** For one of a team's people, who can write all of `configDir`: no link in it is followed. */
  apart?: boolean;
};

export type Refresh = {
  offered: OfferedTool[];
  /** The most tokens it may go on with. */
  limit?: number;
  /** Somebody waits for it. */
  waited?: boolean;
  /** Whether it was stopped on purpose, which is no failure to compact. */
  stopped?: () => boolean;
  /** Told why it was compacted and how long that took, whenever it was tried. */
  tried?: (why: "tools" | "long", ms: number) => void;
};

/** How the node runs one CLI. It judges nothing: what the CLI may do is the node's to say. */
export type Engine = {
  readonly id: TurnStart["agent"]["cli"];
  /** As the operator knows it. */
  readonly name: string;
  readonly capabilities: Capabilities;
  installed(): boolean;
  /** Why it is not there to run, for the operator. */
  missing(): string;
  /** Why a run with `env`, or with the node's own, had no login to answer with, and what to do about it. */
  refused(env?: Env): Promise<ErrorInfo>;
  /** The login for the profiles named, or the node's own; throws `ProfileUnavailable`. */
  login(profiles?: string[]): Promise<EngineLogin>;
  open(
    launch: EngineLaunch,
    spawn: Spawn,
    options?: {
      /** Called each time it writes anything, whether or not it can be read. */
      heard?: () => void;
      keepErrors?: boolean;
    },
  ): Promise<EngineProcess>;
  /** Whether conversation `id` read from outside, as what is kept of it tells; undefined when unknown. */
  readOutside(configDir: string, id: string, apart?: boolean): Promise<boolean | undefined>;
  /**
   * Has a conversation nobody uses take the devpit tools as they are now, where the
   * CLI would go on with those it knew, or shortens one past `limit` tokens. True when it
   * was compacted, now or since it was last told anything.
   */
  refresh(conversation: Kept & Refresh, spawn: Spawn): Promise<boolean>;
  /** Shortens a conversation nobody uses; false when it stays as it was. */
  compact(conversation: Kept, spawn: Spawn): Promise<boolean>;
};
