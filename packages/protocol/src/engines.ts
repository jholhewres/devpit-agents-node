import { z } from "zod";

/** Since 1.2: a node that can run agents on Codex too says so in its `hello`. */
export const ENGINE_CODEX = "engine.codex";
/** Since 1.2: a node that can run agents' turns on OpenCode says so in its `hello`, and its `clis` never do. */
export const ENGINE_OPENCODE = "engine.opencode";

/** Since 1.2: a cloud that answers `chat_search` says so in its `welcome`; to any other the node offers no such tool. */
export const CHAT_SEARCH = "chat.search";

/**
 * What a node's engine for a CLI does, of what changes what the web offers. With
 * none said, Claude Code does all of it and any other CLI nothing.
 */
export const engineInfo = z.object({
  /** Runs NanoBots. */
  nanobots: z.boolean(),
  /** Opens sessions in the terminal. */
  sessions: z.boolean(),
  /** Takes an effort level. */
  effort: z.boolean(),
  /** Loads the MCP servers the CLI has of its own. */
  cliServers: z.boolean(),
});
export type EngineInfo = z.infer<typeof engineInfo>;

/** Characters of an earlier conversation a turn may carry. */
export const CARRIED_CHARS = 8_000;

/** The latest of an agent's conversation on another CLI, for the one that begins now. Data. */
export const carried = z.object({
  text: z.string().min(1).max(CARRIED_CHARS),
  /** Whether that conversation read from outside, as in `memoryCaller`: absent counts as true. */
  outside: z.boolean().optional(),
});
export type Carried = z.infer<typeof carried>;
