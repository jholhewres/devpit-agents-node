import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ConnectionServer, McpProfile } from "@devpit/protocol";
import { type CliServers, type OwnLoaded, ownServers } from "../claude/servers.ts";
import { WITH_HOOKS } from "../claude/with-hooks.ts";
import { writePrivateFile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import type { SecretStore } from "../secrets.ts";
import type { McpCommands } from "./commands.ts";
import {
  buildMcpConfig,
  type ClaudeServer,
  McpConfigError,
  refuseSecrets,
  writeMcpConfig,
} from "./config.ts";
import { type McpServer, type ProcessIdentity, tokenDigest } from "./server.ts";

/** A process's private files: its MCP config, system prompt and settings, named by its token's digest. */
const CONFIG_NAME = /^mcp-([0-9a-f]{32})\.(?:json|prompt|settings)$/;

/**
 * Deletes the MCP configs in `dir` whose process is gone: its token is no
 * longer granted (a node restart leaves these). A live process's config is
 * kept. Files are never opened, only named, so nothing planted under the
 * name (a FIFO, a link, a huge file) can hang or flood the launch.
 */
async function removeStaleConfigs(dir: string, live: Set<string>): Promise<void> {
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const id = CONFIG_NAME.exec(name)?.[1];
    if (id && !live.has(id)) await rm(join(dir, name), { force: true }).catch(() => {});
  }
}

/** Where a process's stdio MCP servers start: beside the process folders, never inside one. */
const startsDir = (dir: string, root: string | undefined) =>
  join(root ?? dirname(dir), ".stdio-start");

/**
 * Whether `.stdio-start` is a real folder; anything else there (a link a
 * process planted) is removed, never followed.
 */
async function realStarts(path: string): Promise<boolean> {
  const kind = await lstat(path).then(
    (s) => (s.isDirectory() ? "dir" : "other"),
    () => "none",
  );
  if (kind === "other") await rm(path, { force: true }).catch(() => {});
  return kind === "dir";
}

/** Removes a start folder, made writable again first if a server changed it. */
async function removeStart(path: string): Promise<void> {
  if (
    await rm(path, { recursive: true, force: true }).then(
      () => true,
      () => false,
    )
  )
    return;
  // Only a real folder: chmod follows a link.
  if (
    !(await lstat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ))
  )
    return;
  await chmod(path, 0o700).catch(() => {});
  await rm(path, { recursive: true, force: true }).catch(() => {});
}

/** Sweeps `dir` and, with `root`, every real folder in it, and dead processes' start folders. */
async function sweep(dir: string, root: string | undefined, mcp: McpServer): Promise<void> {
  const live = mcp.grantedDigests();
  await removeStaleConfigs(dir, live);
  const starts = startsDir(dir, root);
  const names = (await realStarts(starts)) ? await readdir(starts).catch(() => []) : [];
  for (const name of names) {
    if (!live.has(name)) await removeStart(join(starts, name));
  }
  if (!root) return;
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    // Only real folders: a link could point the sweep outside the root.
    if (entry.isDirectory()) await removeStaleConfigs(join(root, entry.name), live);
  }
}

export type PreparedMcp = {
  token: string;
  configPath: string;
  /** The system prompt's file, when one was given: for `--append-system-prompt-file`. */
  promptPath?: string;
  /** Settings that leave some of the CLI's own servers out, when the profile does: for `--settings`. */
  settingsPath?: string;
  strict: boolean;
  servers: string[];
  /** Where its stdio servers start, when it has any. */
  startDir?: [string];
  /** The CLI's own servers that may start, when the node knows; any other is not expected. */
  expected?: string[];
  /** Revokes the token and deletes the config (resolved secrets), the prompt and the settings. */
  dispose(): Promise<void>;
};

/**
 * Grants a process its token, checks the devpit Agents MCP answers it and
 * writes the process's MCP config (0600) into `dir`. Refuses the launch,
 * revoking the token, when any of it fails.
 */
export async function prepareMcp(input: {
  mcp: McpServer;
  identity: ProcessIdentity;
  profile: McpProfile;
  secrets: SecretStore;
  nodeId: string;
  dir: string;
  token?: string;
  /** The operator's MCP allowances (stdio commands, http origins, cli-servers); without it, those are refused. */
  commands?: McpCommands;
  /** What the CLI has of its own; without it, a process with any of those switched off loads none. */
  cliServers?: Pick<CliServers, "known">;
  /** Where a refused launch is recorded; the MCP server's logger when left out. */
  logger?: Logger;
  /**
   * The folder holding every process folder of this kind (the agents' homes,
   * the sessions'): its subfolders are swept of dead processes' configs too,
   * so a restart leaves no resolved secrets in folders not launched again.
   */
  root?: string;
  /** It runs for a person of a team, who can read all it is given: the operator's secrets are not. */
  apart?: boolean;
  /** The process's system prompt, written 0600 beside its config. */
  systemPrompt?: string;
  /**
   * The node's private socket a session reaches the devpit MCP through, and the
   * server entry that does it; without it, loopback TCP with the token.
   */
  channel?: { socket: string; server: (token: string, connection?: string) => ClaudeServer };
  /** The outside services it may use: their address and token stay in the node. */
  connections?: ConnectionServer[];
}): Promise<PreparedMcp> {
  const token = input.mcp.grant(input.identity, input.token);
  let stdioDir = "";
  try {
    // First, so a refused launch still clears what dead processes left behind.
    await sweep(input.dir, input.root, input.mcp);
    // Loading the CLI's own servers in a turn skips the node's MCP approvals, so
    // the operator must allow it on the node; the profile alone cannot.
    // A person has none of the operator's, and their own could bring the shared account's.
    const loadsOwn = input.profile.loadCliServers && !input.apart;
    if (loadsOwn && !(await input.commands?.cliServersAllowed())) {
      throw new McpConfigError(
        "The MCP profile asks to load the CLI's own MCP servers, which this node does not allow. If you want that, run: devpit-node mcp cli-servers allow",
        "mcp_not_allowed",
      );
    }
    if (!(await input.mcp.check(token, 3000, input.channel?.socket))) {
      throw new McpConfigError(
        "The devpit Agents MCP is not reachable; the process was not started.",
        "mcp_unreachable",
      );
    }
    if (input.apart) refuseSecrets(input.profile);
    input.mcp.connect(token, input.connections ?? []);
    const connection = (name: string): ClaudeServer =>
      input.channel?.server(token, name) ?? {
        type: "http",
        url: input.mcp.connectionUrl(name),
        headers: { Authorization: `Bearer ${token}` },
      };
    // Where this process's stdio servers start: its own, empty and read-only, so
    // no server can leave code there for another, and a relative argument reaches nothing.
    stdioDir = join(startsDir(input.dir, input.root), tokenDigest(token));
    if (input.profile.servers.some((s) => s.transport === "stdio")) {
      await realStarts(dirname(stdioDir));
      await mkdir(dirname(stdioDir), { recursive: true, mode: 0o700 });
      await removeStart(stdioDir);
      await mkdir(stdioDir, { mode: 0o700 });
      await chmod(stdioDir, 0o500);
    }
    const config = await buildMcpConfig({
      stdioDir,
      devpitUrl: input.mcp.url,
      token,
      ...(input.channel ? { devpitServer: input.channel.server(token) } : {}),
      connections: Object.fromEntries(
        (input.connections ?? []).map(({ name }) => [name, connection(name)]),
      ),
      profile: input.profile,
      secrets: input.secrets,
      nodeId: input.nodeId,
      ...(input.commands ? { commands: input.commands } : {}),
    });
    // A file, not an argument: other accounts can read a command line, and one argument is capped.
    const promptPath =
      input.systemPrompt !== undefined
        ? join(input.dir, `mcp-${tokenDigest(token)}.prompt`)
        : undefined;
    const servers = Object.keys(config.mcpServers);
    const own: OwnLoaded = loadsOwn
      ? await ownServers({
          off: input.profile.cliServersOff,
          given: servers,
          // In a turn the tools of every server it is given run unasked.
          unasked: servers,
          own: input.cliServers,
          logger: input.logger ?? silentLogger,
          of: { agentId: input.identity.agentId, turnId: input.identity.turnId },
        })
      : { settings: {}, strict: true, expected: [] };
    // One file per process: two processes in one folder never share or delete each other's.
    const configPath = join(input.dir, `mcp-${tokenDigest(token)}.json`);
    const settingsPath = own.settings.deniedMcpServers
      ? join(input.dir, `mcp-${tokenDigest(token)}.settings`)
      : undefined;
    const files = [configPath, promptPath, settingsPath].filter((path) => path !== undefined);
    const remove = () => Promise.all(files.map((path) => rm(path, { force: true })));
    try {
      await writeMcpConfig(configPath, config);
      if (promptPath) await writePrivateFile(promptPath, input.systemPrompt ?? "");
      if (settingsPath)
        await writePrivateFile(settingsPath, JSON.stringify({ ...own.settings, env: WITH_HOOKS }));
    } catch (error) {
      await remove();
      throw error;
    }
    return {
      token,
      configPath,
      ...(promptPath ? { promptPath } : {}),
      ...(settingsPath ? { settingsPath } : {}),
      strict: own.strict,
      ...(own.expected ? { expected: own.expected } : {}),
      servers,
      ...(input.profile.servers.some((s) => s.transport === "stdio")
        ? { startDir: [stdioDir] as [string] }
        : {}),
      dispose: async () => {
        input.mcp.revoke(token);
        await remove();
        await removeStart(stdioDir);
      },
    };
  } catch (error) {
    input.mcp.revoke(token);
    if (stdioDir) await removeStart(stdioDir);
    if (error instanceof McpConfigError) {
      // The message names servers, commands and secret names, never a secret's value.
      (input.logger ?? input.mcp.logger).warn("refused to start a process: its MCP config", {
        code: error.code,
        why: error.message,
        category: input.identity.category,
        agentId: input.identity.agentId,
        turnId: input.identity.turnId,
        sessionId: input.identity.sessionId,
      });
    }
    throw error;
  }
}
