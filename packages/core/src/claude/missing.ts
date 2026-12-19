import { refusedClaude } from "../windows/claude.ts";
import { windows } from "../windows/path.ts";

/** Why there is no Claude Code to run, for the operator. */
export function claudeMissing(on = "this node"): string {
  const refused = windows ? refusedClaude() : undefined;
  return refused
    ? `Claude Code was found at ${refused}, but other accounts of this computer can change it there, so it is not run. Install it for your own account: https://code.claude.com/docs/en/setup`
    : `Claude Code is not installed on ${on}.`;
}
