import type { ErrorInfo } from "@devpit/protocol";
import { parseStatus } from "../detect.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";

/**
 * Why a run of the CLI had no login to answer with, and what to do about it.
 * `claude -p` is to run in its bare mode by default, which reads no subscription
 * login (code.claude.com/docs/en/headless): then the CLI is logged in, as its own
 * status says, and still refuses the run: `cli_outdated`, as signing in again changes
 * nothing. One whose status says nothing is told to sign in. `env` is what the run had.
 */
export async function loginRefused(
  bin: string,
  env: Record<string, string>,
  exec: Exec = defaultExec,
): Promise<ErrorInfo> {
  const loggedIn = await exec([bin, "auth", "status", "--json"], { env, timeoutMs: 15_000 }).then(
    ({ stdout }) => parseStatus(stdout).loggedIn,
    () => undefined,
  );
  if (loggedIn)
    return {
      code: "cli_outdated",
      message:
        "Claude Code is logged in on this computer, but this version of it did not use that login to answer. Update the node (`devpit-node update`). If it goes on, go back to the version of Claude Code you had, or set ANTHROPIC_API_KEY for the node.",
    };
  return {
    code: "cli_login",
    message:
      "Claude Code is not logged in on this computer. Run `claude auth login` there, then send it again.",
  };
}
