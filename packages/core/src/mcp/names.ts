/** The name Claude Code gives a server in its tools' names, `mcp__NAME__tool`. */
export function toolPrefix(server: string): string {
  const plain = server.replace(/[^a-zA-Z0-9_-]/g, "_");
  const name = server.startsWith("claude.ai ")
    ? plain.replace(/_+/g, "_").replace(/^_|_$/g, "")
    : plain;
  return `mcp__${name}__`;
}

/**
 * Whether a server of the CLI's own passes for one the process is given: a
 * rule that lets `claude_ai_Mail` run unasked holds for `claude.ai Mail` too.
 */
export function passesFor(own: string, given: string[]): boolean {
  // Of two with the very same name the CLI starts the one it is given. A longer one counts:
  // Claude Code 2.1.346 tells `a__b` and `a_` from `a`, which its documentation does not promise.
  return !given.includes(own) && given.some((name) => toolPrefix(own).startsWith(toolPrefix(name)));
}
