/**
 * Has Claude Code run with its hooks, which hold a session's permissions: the
 * modes of its own that leave them out are off, whatever the node's environment
 * or the operator's settings say. It goes in both the environment and the
 * settings the node passes, as the settings outrank the environment.
 */
export const WITH_HOOKS = { CLAUDE_CODE_SIMPLE: "0", CLAUDE_CODE_SAFE_MODE: "0" } as const;
