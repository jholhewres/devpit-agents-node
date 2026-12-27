import { existsSync, readFileSync } from "node:fs";
import { cliProfileName, DEFAULT_PROFILE, NODE_WS_PATH } from "@devpit/protocol";
import { z } from "zod";
import type { CommandAccount } from "./claude/commands.ts";
import { claudeConfigDir } from "./claude/config-dir.ts";
import { readJson, writePrivateFile } from "./files.ts";
import type { NodeEnv } from "./paths.ts";

/** Where each environment's cloud is when nothing names one: `dev` is a cloud run on this computer. */
export const DEFAULT_CLOUD_URL = "ws://127.0.0.1:8787/node";
export const PRODUCTION_CLOUD_URL = "wss://agents.devpit.app/node";

/** A full path, as this computer writes one. */
const configFolder = z
  .string()
  .regex(/^(?:\/|[A-Za-z]:[\\/])/)
  .max(4096);

export const nodeConfig = z.object({
  cloud: z.string().optional(),
  name: z.string().min(1).max(64).optional(),
  mcpPort: z.number().int().min(0).max(65535).optional(),
  claude: z.string().optional(),
  /** The Claude Code profile agents run with (its CLAUDE_CONFIG_DIR): a folder's name, never read. */
  claudeConfigDir: configFolder.optional(),
  /** Other Claude Code profiles agents may run with, by the operator's name for each. */
  claudeProfiles: z
    .record(
      cliProfileName.refine((name) => name !== DEFAULT_PROFILE),
      configFolder,
    )
    .optional(),
  /** Of those, the ones a command of the person's opens (`claude/commands.ts`). */
  claudeCommands: z
    .record(
      cliProfileName,
      z.object({
        command: z.string().min(1).max(4096),
        args: z.array(z.string().max(4096)).max(32).optional(),
        file: z.string().max(4096).optional(),
        skips: z.boolean().optional(),
      }),
    )
    .optional(),
  /** The one of them agents run with, when it is the default account. */
  claudeDefault: cliProfileName.optional(),
});
export type NodeConfig = z.infer<typeof nodeConfig>;

export async function loadConfig(path: string): Promise<NodeConfig> {
  const data = await readJson(path);
  if (data === undefined) return {};
  const parsed = nodeConfig.safeParse(data);
  if (!parsed.success) throw new Error(`Invalid config at ${path}`);
  return parsed.data;
}

/**
 * The folders of the Claude Code profiles agents run with: the default one, and
 * those named in the config now. Throws when the config cannot be read.
 */
export function profileFolders(path: string, env: Record<string, string | undefined>): string[] {
  const own = claudeConfigDir(env);
  if (!existsSync(path)) return [own];
  const { claudeConfigDir: chosen, claudeProfiles = {} } = nodeConfig.parse(
    JSON.parse(readFileSync(path, "utf8")),
  );
  return [own, ...(chosen ? [chosen] : []), ...Object.values(claudeProfiles)];
}

/** The accounts a command opens, with the folder each uses. */
export function commandAccounts({
  claudeCommands = {},
  claudeProfiles = {},
}: NodeConfig): Record<string, CommandAccount> {
  return Object.fromEntries(
    Object.entries(claudeCommands).flatMap(([name, command]) => {
      const dir = Object.hasOwn(claudeProfiles, name) ? claudeProfiles[name] : undefined;
      return dir ? [[name, { ...command, dir }]] : [];
    }),
  );
}

/** Changes some of the config, keeping the rest; `undefined` removes one. */
export async function changeConfig(
  path: string,
  change: { [K in keyof NodeConfig]?: NodeConfig[K] | undefined },
): Promise<void> {
  const next = nodeConfig.parse({ ...(await loadConfig(path)), ...change });
  await writePrivateFile(path, `${JSON.stringify(next, null, 2)}\n`);
}

/** `implicit` marks the local default, used because nothing named a cloud. */
export type CloudEndpoint = { ws: string; http: string; implicit?: true };

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Normalises a cloud URL given as ws(s):// or http(s)://, with or without the
 * /node path. Plain ws/http is accepted only for loopback hosts.
 */
export function cloudEndpoint(raw: string): CloudEndpoint {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid cloud URL: ${raw}`);
  }
  const secure = url.protocol === "wss:" || url.protocol === "https:";
  const plain = url.protocol === "ws:" || url.protocol === "http:";
  if (!secure && !plain) throw new Error(`Unsupported cloud URL scheme: ${url.protocol}`);
  if (plain && !LOOPBACK.has(url.hostname)) {
    throw new Error(`Refusing an unencrypted cloud URL for a non-loopback host: ${url.hostname}`);
  }
  if (url.username || url.password) throw new Error("A cloud URL must not carry credentials");
  const host = url.host;
  const path = url.pathname.replace(/\/+$/, "");
  const base = path.endsWith(NODE_WS_PATH) ? path.slice(0, -NODE_WS_PATH.length) : path;
  return {
    ws: `${secure ? "wss" : "ws"}://${host}${base}${NODE_WS_PATH}`,
    http: `${secure ? "https" : "http"}://${host}${base}`,
  };
}

/**
 * Flag, then DEVPIT_NODE_CLOUD, then config, then the environment's own:
 * production, or for `dev` the local default (marked implicit, since any
 * account on this computer can listen there).
 */
export function resolveCloud(
  flag: string | undefined,
  env: Record<string, string | undefined>,
  config: NodeConfig,
  which: NodeEnv = "prod",
): CloudEndpoint {
  const named = flag || env.DEVPIT_NODE_CLOUD || config.cloud;
  if (named) return cloudEndpoint(named);
  if (which === "prod") return cloudEndpoint(PRODUCTION_CLOUD_URL);
  return { ...cloudEndpoint(DEFAULT_CLOUD_URL), implicit: true };
}
