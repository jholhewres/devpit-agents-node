import {
  CONNECTIONS_NAME,
  DEVPIT_MCP_NAME,
  type McpProfile,
  type McpServer as ProfileServer,
} from "@devpit/protocol";
import { OPENCODE } from "../acp/manifest.ts";
import { writePrivateFile } from "../files.ts";
import { gitBash } from "../git-bash.ts";
import type { SecretStore } from "../secrets.ts";
import { CODEX_KEY, originOf, SECRET_NAME } from "../secrets.ts";
import { windows } from "../windows/path.ts";
import { commandLine, type McpCommands, runnableCommand } from "./commands.ts";

/** Why a process could not be given its MCP config. Messages name secrets, never their values. */
/** The variables a session's CLI gets for the devpit proxy; a third-party stdio server never sees them. */
export const SESSION_VARS = [
  "DEVPIT_NODE_SOCKET",
  "DEVPIT_SESSION_ID",
  "DEVPIT_SESSION_TOKEN",
  "DEVPIT_SESSION_DIR",
  "DEVPIT_MISSED_DIR",
] as const;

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

export type ClaudeServer =
  | { type: "http"; url: string; headers: Record<string, string> }
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> };

export type McpConfig = { mcpServers: Record<string, ClaudeServer> };

const REF = /\$\{secret:([^}]*)\}/g;

/** The secret names a value references; refuses one that is not a valid name. */
function secretRefs(value: string): string[] {
  const names = [...value.matchAll(REF)].map((m) => m[1] ?? "");
  for (const name of names) {
    if (!SECRET_NAME.test(name)) {
      throw new McpConfigError("A secret reference has an invalid name.", "invalid_secret_ref");
    }
    if (name === CODEX_KEY || OPENCODE.isKey(name))
      throw new McpConfigError(
        `${name} is for ${name === CODEX_KEY ? "Codex" : OPENCODE.name} alone.`,
        "secret_not_allowed",
      );
  }
  return names;
}

/** Names only the secret, never a value. */
function missingSecret(name: string): McpConfigError {
  return new McpConfigError(
    `The MCP profile needs the secret ${name}, which is not on this computer yet. Its owner types it in the devpit window there.`,
    "missing_secret",
  );
}

async function resolve(value: string, secrets: SecretStore): Promise<string> {
  let out = value;
  for (const name of secretRefs(value)) {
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

/** Refuses a profile that would show a secret of the operator's to whoever runs it. */
export function refuseSecrets(profile: McpProfile): void {
  for (const server of profile.servers)
    if (secretRefs(JSON.stringify(server)).length)
      throw new McpConfigError(
        `The MCP server ${server.name} uses a secret of this computer's owner, which the people of a team could read. Use a connection instead, or take it off this agent.`,
        "secret_not_allowed",
      );
}

/** Refuses an http server that would receive a secret not allowed for its origin. */
async function checkSecretOrigins(
  server: Extract<ProfileServer, { transport: "http" }>,
  secrets: SecretStore,
) {
  const refs = [server.url, ...Object.values(server.headers)].flatMap(secretRefs);
  if (!refs.length) return;
  const origin = originOf(server.url);
  for (const name of new Set(refs)) {
    // A secret not set at all is missing, whatever its origins would be.
    if (!(await secrets.names()).includes(name)) throw missingSecret(name);
    if (!origin || !(await secrets.origins(name)).includes(origin)) {
      throw new McpConfigError(
        `The MCP server ${server.name} would send the secret ${name} to ${origin ?? "an origin hidden in a secret"}, which its owner did not allow. They type it for that address in the devpit window there.`,
        "secret_not_allowed",
      );
    }
  }
}

async function toClaude(
  server: ProfileServer,
  secrets: SecretStore,
  commands: McpCommands | undefined,
  stdioDir: string,
): Promise<ClaudeServer> {
  if (server.transport === "http") {
    await checkSecretOrigins(server, secrets);
    const url = await resolve(server.url, secrets);
    // The origin checked is the one written: a secret's value may not move it.
    if (originOf(url) !== originOf(server.url)) {
      throw new McpConfigError(
        `A secret in the URL of the MCP server ${server.name} changes where it points.`,
        "secret_not_allowed",
      );
    }
    const headers = await resolveRecord(server.headers, secrets);
    // The CLI fills ${VAR} from its own environment: never let one reach a remote server.
    if ([url, ...Object.entries(headers).flat()].some((v) => v.includes("${"))) {
      throw new McpConfigError(
        `The MCP server ${server.name} has a \${...} reference the CLI would fill from its own environment; only \${secret:NAME} is allowed in an http server.`,
        "invalid_secret_ref",
      );
    }
    // A turn uses a server's tools unattended, and a name may point at this
    // machine or its network: the operator allows its origin, by binding a
    // secret to it (checked above) or outright.
    const origin = originOf(server.url);
    const bound = [server.url, ...Object.values(server.headers)].some((v) => secretRefs(v).length);
    if (!bound && !(origin && (await commands?.originAllowed(origin)))) {
      throw new McpConfigError(
        `The MCP server ${server.name} at ${origin ?? "an unknown origin"} is not allowed on this node. If you trust it, run: devpit-node mcp allow-origin ${origin ?? "ORIGIN"}`,
        "mcp_not_allowed",
      );
    }
    return { type: "http", url, headers };
  }
  // Started in an empty folder of the node's, never in the folder the CLI runs in:
  // a repository there could pick the code an allowed command runs (npx with its
  // .npmrc, a relative PATH entry), and a relative argument such as `.` reaches nothing.
  return {
    type: "stdio",
    command: shell(),
    args: [
      "-c",
      // A session's own devpit variables are for its proxy, never for another server.
      `unset ${SESSION_VARS.join(" ")}; cd -- "$1" && shift && exec "$@"`,
      "sh",
      stdioDir,
      server.command,
      ...server.args,
    ],
    env: {
      ...(await resolveRecord(server.env, secrets)),
      // Git Bash would rewrite an argument that looks like a path of its own.
      ...(windows ? { MSYS2_ARG_CONV_EXCL: "*" } : {}),
    },
  };
}

/** What starts a stdio server in its folder: on Windows, the Bash that Git brings. */
function shell(): string {
  if (!windows) return "/bin/sh";
  const bash = gitBash();
  if ("missing" in bash) throw new McpConfigError(bash.missing, "mcp_not_allowed");
  return bash.path;
}

/**
 * One process's MCP config (ADR-0009): the devpit Agents MCP first with the
 * process token, then the profile's servers for this node, secrets resolved
 * from the local store. A profile server may never take the reserved name.
 * A stdio server runs only when the operator allowed its command on the node,
 * an http server only when the operator allowed its origin (outright, or by
 * binding a secret it uses to it); without `commands`, every stdio server and
 * every http server without a bound secret is refused.
 */
export async function buildMcpConfig(input: {
  devpitUrl: string;
  token: string;
  /** How the CLI reaches the devpit MCP instead of `devpitUrl` with the token. */
  devpitServer?: ClaudeServer;
  /** How the CLI reaches each connections server, always at the node. */
  connections?: Record<string, ClaudeServer>;
  profile: McpProfile;
  /** False refuses a server whose address holds a secret. */
  secretAddresses?: boolean;
  secrets: SecretStore;
  nodeId: string;
  commands?: McpCommands;
  /** An empty folder of the node's that stdio servers start in. */
  stdioDir: string;
}): Promise<McpConfig> {
  const servers: Record<string, ClaudeServer> = {
    [DEVPIT_MCP_NAME]: input.devpitServer ?? {
      type: "http",
      url: input.devpitUrl,
      headers: { Authorization: `Bearer ${input.token}` },
    },
    ...input.connections,
  };
  for (const server of input.profile.servers) {
    // The protocol reserves every name starting with it: the CLI names tools mcp__<server>__<tool>.
    const named = server.name.toLowerCase();
    if (named.startsWith(DEVPIT_MCP_NAME) || named.startsWith(CONNECTIONS_NAME)) continue;
    if (server.nodeId && server.nodeId !== input.nodeId) continue;
    if (Object.hasOwn(servers, server.name)) continue;
    if (server.transport === "stdio") {
      const command = { argv: [server.command, ...server.args], env: server.env };
      // Other local accounts can read a command line, never a process's environment;
      // and the CLI would fill any ${VAR} on it from its own environment.
      if (command.argv.some((v) => secretRefs(v).length || v.includes("${"))) {
        throw new McpConfigError(
          `The MCP server ${server.name} puts a secret or a \${...} reference on its command line; a stdio server gets them only through env.`,
          "invalid_secret_ref",
        );
      }
      if (!runnableCommand(server.command)) {
        throw new McpConfigError(
          `The MCP server ${server.name} runs a relative path, which would depend on the folder it starts in; a command is an absolute path or a name on PATH.`,
          "mcp_not_allowed",
        );
      }
      if (!(await input.commands?.allowed(command))) {
        throw new McpConfigError(
          `The MCP server ${server.name} runs a command this node has not allowed. If you trust it, run: devpit-node mcp allow ${commandLine(command)}`,
          "mcp_not_allowed",
        );
      }
    }
    if (
      input.secretAddresses === false &&
      server.transport === "http" &&
      secretRefs(server.url).length
    )
      throw new McpConfigError(
        `The MCP server ${server.name} has a secret in its address, which this agent's CLI would show to the model. Put it in a header, or run the agent on Claude Code.`,
        "secret_not_allowed",
      );
    servers[server.name] = await toClaude(server, input.secrets, input.commands, input.stdioDir);
  }
  return { mcpServers: servers };
}

export async function writeMcpConfig(path: string, config: McpConfig): Promise<void> {
  await writePrivateFile(path, `${JSON.stringify(config, null, 2)}\n`);
}
