import { homedir } from "node:os";
import { join } from "node:path";

/** Where a node keeps its state. One instance per node; nothing global. */
export type NodePaths = {
  home: string;
  config: string;
  credentials: string;
  privateKey: string;
  settings: string;
  allowlist: string;
  secrets: string;
  state: string;
  agents: string;
  sessions: string;
  memory: string;
  run: string;
};

export function defaultHome(env: Record<string, string | undefined> = process.env): string {
  return env.DEVPIT_NODE_HOME || join(homedir(), ".devpit-node");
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
    state: join(home, "state.json"),
    agents: join(home, "agents"),
    sessions: join(home, "sessions"),
    memory: join(home, "memory"),
    run: join(home, "run"),
  };
}
