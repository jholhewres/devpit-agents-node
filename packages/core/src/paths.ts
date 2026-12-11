import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Where a node keeps its state. One instance per node; nothing global. */
export type NodePaths = {
  home: string;
  config: string;
  credentials: string;
  privateKey: string;
  settings: string;
  allowlist: string;
  secrets: string;
  mcpCommands: string;
  /** The operator's consent to typing in live terminals from the web. */
  terminal: string;
  state: string;
  agents: string;
  /** Which config dir each agent's CLI conversations were made under. */
  conversations: string;
  sessions: string;
  /** The operator's permission levels for sessions: default and ceiling. */
  permissions: string;
  /** Which of the CLI's own settings sessions and turns load. */
  sources: string;
  /** Whether the Assistant may answer permission prompts for the operator. */
  assistantAnswers: string;
  memory: string;
  run: string;
};

/** The node home, absolute: a relative DEVPIT_NODE_HOME is resolved where it was given. */
export function defaultHome(env: Record<string, string | undefined> = process.env): string {
  return resolve(env.DEVPIT_NODE_HOME || join(homedir(), ".devpit-node"));
}

export function nodePaths(home: string): NodePaths {
  return {
    home,
    config: join(home, "config.json"),
    credentials: join(home, "credentials.json"),
    privateKey: join(home, "node-key.pem"),
    settings: join(home, "settings.json"),
    allowlist: join(home, "allowlist.json"),
    secrets: join(home, "secrets.json"),
    mcpCommands: join(home, "mcp-commands.json"),
    terminal: join(home, "terminal.json"),
    state: join(home, "state.json"),
    agents: join(home, "agents"),
    conversations: join(home, "conversations"),
    sessions: join(home, "sessions"),
    permissions: join(home, "permissions.json"),
    sources: join(home, "sources.json"),
    assistantAnswers: join(home, "assistant-answers.json"),
    memory: join(home, "memory"),
    run: join(home, "run"),
  };
}
