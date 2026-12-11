import { NODE_WS_PATH } from "@devpit/protocol";
import { z } from "zod";
import { readJson } from "./files.ts";
import type { NodeEnv } from "./paths.ts";

/** Where each environment's cloud is when nothing names one: `dev` is a cloud run on this computer. */
export const DEFAULT_CLOUD_URL = "ws://127.0.0.1:8787/node";
export const PRODUCTION_CLOUD_URL = "wss://agents.devpit.app/node";

export const nodeConfig = z.object({
  cloud: z.string().optional(),
  name: z.string().min(1).max(64).optional(),
  mcpPort: z.number().int().min(0).max(65535).optional(),
  anchored: z.string().optional(),
  claude: z.string().optional(),
});
export type NodeConfig = z.infer<typeof nodeConfig>;

export async function loadConfig(path: string): Promise<NodeConfig> {
  const data = await readJson(path);
  if (data === undefined) return {};
  const parsed = nodeConfig.safeParse(data);
  if (!parsed.success) throw new Error(`Invalid config at ${path}`);
  return parsed.data;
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
