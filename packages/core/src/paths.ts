import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Where a node keeps its state. One instance per node; nothing global. */
export type NodePaths = {
  home: string;
  config: string;
  credentials: string;
  privateKey: string;
  /** Which pairing the cloud revoked: the node does nothing more for it. */
  revoked: string;
  settings: string;
  allowlist: string;
  secrets: string;
  /** Keys of services, each for the calls of one agent: no profile names them. */
  services: string;
  mcpCommands: string;
  /** The operator's consent to typing in live terminals from the web. */
  terminal: string;
  /** The operator's consent to telling the paths of folders outside the allow-list. */
  folderSuggestions: string;
  /** The tools of other MCP servers sessions call without asking, as the operator said. */
  mcpReads: string;
  /** How the desktop app runs this node, where it does in place of a service. */
  app: string;
  /** Until when the operator wants a closer log. */
  diagnosis: string;
  state: string;
  agents: string;
  /** The node's own Codex folder: its settings and conversations, never a login. */
  codex: string;
  /** Which config dir each agent's CLI conversations were made under. */
  conversations: string;
  sessions: string;
  /** What opening a closed session again needs. */
  closedSessions: string;
  /** Which of the node's tools each CLI conversation was last compacted for. */
  toolRefresh: string;
  /** The turns that ran here, so that none runs twice. */
  ranTurns: string;
  /** The attempts of NanoBots' missions that may have written and must not run twice. */
  ranAttempts: string;
  /** The most this computer runs at once, where its operator said so. */
  ceilings: string;
  /** The operator's permission levels for sessions: default and ceiling. */
  permissions: string;
  /** Which of the CLI's own settings sessions and turns load. */
  sources: string;
  projectAccounts: string;
  /** The folders whose own settings and hooks the operator trusts, and where the node answered for them. */
  trustedFolders: string;
  /** Whether the Assistant may answer permission prompts for the operator. */
  assistantAnswers: string;
  /** The keys approvals are signed with, and the approvals held. */
  approvalKeys: string;
  approvals: string;
  /** Whether the node updates itself, as its operator said. */
  updates: string;
  /** What it saw of releases: its place in a rollout, and the one that failed here. */
  updateState: string;
  memory: string;
  /** The tokens of runs whose CLI keeps no record (docs/usage-log.md). */
  usage: string;
  /** Signed Specialists, what they have installed and their reports. */
  specialists: string;
  /** What only the person can do, asked for and not done yet. */
  actions: string;
  /** What a team's people have here, each in a folder no other sees. */
  people: string;
  run: string;
  /** What the node runs, for the one after it should this one die. */
  owned: string;
};

/**
 * Which devpit Agents a node belongs to: production, or a cloud run locally.
 * Each has its own home, and with it its own pairing, keys, settings, node
 * socket and tmux server, so both run side by side on one computer.
 */
export const NODE_ENVS = ["prod", "dev"] as const;
export type NodeEnv = (typeof NODE_ENVS)[number];

/** The environment a name gives; undefined when it is not one. */
export function nodeEnv(name: string | undefined): NodeEnv | undefined {
  return NODE_ENVS.find((e) => e === name);
}

/** The node home, absolute: a relative DEVPIT_NODE_HOME is resolved where it was given. */
export function defaultHome(
  env: Record<string, string | undefined> = process.env,
  which: NodeEnv = "prod",
): string {
  if (env.DEVPIT_NODE_HOME) return resolve(env.DEVPIT_NODE_HOME);
  return join(env.HOME || homedir(), which === "prod" ? ".devpit-node" : `.devpit-node-${which}`);
}

export function nodePaths(home: string): NodePaths {
  return {
    home,
    config: join(home, "config.json"),
    credentials: join(home, "credentials.json"),
    privateKey: join(home, "node-key.pem"),
    revoked: join(home, "revoked.json"),
    settings: join(home, "settings.json"),
    allowlist: join(home, "allowlist.json"),
    secrets: join(home, "secrets.json"),
    services: join(home, "services.json"),
    mcpCommands: join(home, "mcp-commands.json"),
    terminal: join(home, "terminal.json"),
    folderSuggestions: join(home, "folder-suggestions.json"),
    mcpReads: join(home, "mcp-reads.json"),
    app: join(home, "app.json"),
    diagnosis: join(home, "diagnosis.json"),
    state: join(home, "state.json"),
    agents: join(home, "agents"),
    codex: join(home, "codex"),
    conversations: join(home, "conversations"),
    sessions: join(home, "sessions"),
    closedSessions: join(home, "closed-sessions.json"),
    toolRefresh: join(home, "tool-refresh.json"),
    ranTurns: join(home, "ran-turns.json"),
    ranAttempts: join(home, "ran-attempts.json"),
    ceilings: join(home, "limits.json"),
    permissions: join(home, "permissions.json"),
    sources: join(home, "sources.json"),
    projectAccounts: join(home, "project-accounts.json"),
    trustedFolders: join(home, "trusted-folders.json"),
    assistantAnswers: join(home, "assistant-answers.json"),
    approvalKeys: join(home, "approval-keys.json"),
    approvals: join(home, "approvals.json"),
    updates: join(home, "updates.json"),
    updateState: join(home, "update-state.json"),
    memory: join(home, "memory"),
    usage: join(home, "usage"),
    specialists: join(home, "specialists"),
    actions: join(home, "actions"),
    people: join(home, "people"),
    run: join(home, "run"),
    owned: join(home, "run", "owned.json"),
  };
}
