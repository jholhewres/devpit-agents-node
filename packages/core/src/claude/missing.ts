import { launcherOfClaude, refusedClaude } from "../windows/claude.ts";
import { windows } from "../windows/path.ts";

/** Why there is no Claude Code to run, for the operator. */
export function claudeMissing(
  on = "this node",
  env: Record<string, string | undefined> = process.env,
): string {
  const refused = windows ? refusedClaude(env) : undefined;
  if (refused)
    return `Claude Code was found at ${refused}, but other accounts of this computer can change it there, so it is not run. Install it for your own account: https://code.claude.com/docs/en/setup`;
  const launcher = windows ? launcherOfClaude(env) : undefined;
  if (launcher)
    return `${launcher} only launches Claude Code and is not the program itself, so the node does not use it. ${INSTALL}`;
  return windows
    ? `Claude Code was not found on ${on}, or the one named in the node's config is not a program it can run. ${INSTALL}`
    : `Claude Code is not installed on ${on}.`;
}

const INSTALL =
  "Install Claude Code with its official installer, in PowerShell: irm https://claude.ai/install.ps1 | iex";
