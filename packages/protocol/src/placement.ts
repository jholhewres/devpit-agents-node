/**
 * What stays on the operator's computer and what devpit Agents holds. The
 * node's own screen and the web show this one list; docs/protocol.md has it too.
 */
export const DATA_PLACES = {
  /** Only on this computer: never sent. */
  local: [
    "cli_login",
    "node_private_key",
    "secrets",
    "mcp_commands",
    "project_files",
    "cli_transcripts",
    "node_choices",
  ],
  /** Set only on this computer; the cloud keeps a copy to show. */
  shown: ["folders", "terminal_input", "permission_choices", "detected_tools"],
  /** Kept in the cloud. */
  cloud: [
    "agents_tasks",
    "projects",
    "conversations",
    "memory",
    "turn_activity",
    "session_state",
    "approvals",
    "nanobots",
    "connections",
    "mcp_profiles",
    "cli_servers",
    "node_name_limits",
    "node_token_hash",
  ],
  /** Passes through the cloud while someone watches, and is not kept. */
  relayed: ["live_terminal", "session_screen", "repository", "folder_suggestions"],
} as const;

export type DataPlace = keyof typeof DATA_PLACES;
export type DataItem = (typeof DATA_PLACES)[DataPlace][number];
