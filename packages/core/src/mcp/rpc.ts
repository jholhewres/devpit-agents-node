import { z } from "zod";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
/** The newest MCP version the node's own servers speak. */
export const MCP_VERSION = SUPPORTED_VERSIONS[0] as string;

export const rpcRequest = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(128), z.number()]).optional(),
  method: z.string().max(128),
  params: z.record(z.string(), z.unknown()).optional(),
});

type RpcId = string | number | null;
export const rpcError = (id: RpcId, code: number, message: string) => ({
  jsonrpc: "2.0" as const,
  id,
  error: { code, message },
});
export const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });

/** What an MCP server of the node's answers to `initialize`. */
export function rpcWelcome(
  params: Record<string, unknown>,
  server: { name: string; title: string; version: string },
) {
  const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
  return {
    protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : MCP_VERSION,
    capabilities: { tools: { listChanged: false } },
    serverInfo: server,
  };
}

/** The token a request came with, or "". */
export function bearerOf(req: Request): string {
  const auth = req.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}
