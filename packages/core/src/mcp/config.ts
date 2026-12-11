import {
  DEVPIT_MCP_NAME,
  type McpProfile,
  type McpServer as ProfileServer,
} from "@devpit/protocol";
import { writePrivateFile } from "../files.ts";
import type { SecretStore } from "../secrets.ts";
import { originOf, SECRET_NAME } from "../secrets.ts";
import { commandLine, type McpCommands } from "./commands.ts";

/** Why a process could not be given its MCP config. Messages name secrets, never their values. */
export class McpConfigError extends Error {
  constructor(
    message: string,
    readonly code:
      | "missing_secret"
      | "invalid_secret_ref"
      | "mcp_unreachable"
      | "mcp_not_allowed"
      | "secret_not_allowed",
  ) {
    super(message);
  }
}

type ClaudeServer =
  | { type: "http"; url: string; headers: Record<string, string> }
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> };

export type McpConfig = { mcpServers: Record<string, ClaudeServer> };

const REF = /\$\{secret:([^}]*)\}/g;

/** Names only the secret, never a value. */
function missingSecret(name: string): McpConfigError {
  return new McpConfigError(
    `The MCP profile needs the secret ${name}; set it with \`devpit-node secrets set ${name}\`.`,
    "missing_secret",
  );
}

async function resolve(value: string, secrets: SecretStore): Promise<string> {
  const names = [...value.matchAll(REF)].map((m) => m[1] ?? "");
  let out = value;
  for (const name of names) {
    if (!SECRET_NAME.test(name)) {
      throw new McpConfigError("A secret reference has an invalid name.", "invalid_secret_ref");
    }
    const secret = await secrets.get(name);
    if (secret === undefined) throw missingSecret(name);
    out = out.split(`\${secret:${name}}`).join(secret);
  }
  return out;
}

async function resolveRecord(record: Record<string, string>, secrets: SecretStore) {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) out[key] = await resolve(value, secrets);
  return out;
}

/** Refuses an http server that would receive a secret not allowed for its origin. */
async function checkSecretOrigins(
  server: Extract<ProfileServer, { transport: "http" }>,
  secrets: SecretStore,
) {
  const refs = [server.url, ...Object.values(server.headers)].flatMap((v) =>
    [...v.matchAll(REF)].map((m) => m[1] ?? ""),
  );
  if (!refs.length) return;
  const origin = originOf(server.url);
  for (const name of new Set(refs)) {
    if (!SECRET_NAME.test(name)) {
      throw new McpConfigError("A secret reference has an invalid name.", "invalid_secret_ref");
    }
    // A secret not set at all is missing, whatever its origins would be.
    if (!(await secrets.names()).includes(name)) throw missingSecret(name);
    if (!origin || !(await secrets.origins(name)).includes(origin)) {
      throw new McpConfigError(
        `The MCP server ${server.name} would send the secret ${name} to ${origin ?? "an origin hidden in a secret"}. If you trust it, run: devpit-node secrets allow ${name} ${origin ?? "ORIGIN"}`,
        "secret_not_allowed",
      );
    }
  }
}

async function toClaude(server: ProfileServer, secrets: SecretStore): Promise<ClaudeServer> {
  if (server.transport === "http") {
    await checkSecretOrigins(server, secrets);
    return {
      type: "http",
      url: await resolve(server.url, secrets),
      headers: await resolveRecord(server.headers, secrets),
    };
  }
  const args: string[] = [];
  for (const arg of server.args) args.push(await resolve(arg, secrets));
  return {
    type: "stdio",
    command: await resolve(server.command, secrets),
    args,
    env: await resolveRecord(server.env, secrets),
  };
}

/**
 * One process's MCP config (ADR-0009): the devpit Agents MCP first with the
 * process token, then the profile's servers for this node, secrets resolved
 * from the local store. A profile server may never take the reserved name.
 * A stdio server runs only when the operator allowed its command on the node;
 * without `commands`, every stdio server is refused.
 */
export async function buildMcpConfig(input: {
  devpitUrl: string;
  token: string;
  profile: McpProfile;
  secrets: SecretStore;
  nodeId: string;
  commands?: McpCommands;
}): Promise<McpConfig> {
  const servers: Record<string, ClaudeServer> = {
    [DEVPIT_MCP_NAME]: {
      type: "http",
      url: input.devpitUrl,
      headers: { Authorization: `Bearer ${input.token}` },
    },
  };
  for (const server of input.profile.servers) {
    if (server.name.toLowerCase() === DEVPIT_MCP_NAME) continue;
    if (server.nodeId && server.nodeId !== input.nodeId) continue;
    if (Object.hasOwn(servers, server.name)) continue;
    if (server.transport === "stdio") {
      const command = { argv: [server.command, ...server.args], env: server.env };
      if (!(await input.commands?.allowed(command))) {
        throw new McpConfigError(
          `The MCP server ${server.name} runs a command this node has not allowed. If you trust it, run: devpit-node mcp allow ${commandLine(command)}`,
          "mcp_not_allowed",
        );
      }
    }
    servers[server.name] = await toClaude(server, input.secrets);
  }
  return { mcpServers: servers };
}

export async function writeMcpConfig(path: string, config: McpConfig): Promise<void> {
  await writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`);
}
