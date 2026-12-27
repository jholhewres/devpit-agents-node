import {
  AssistantAnswers,
  above,
  CLI_MODE,
  LEVELS,
  PermissionError,
  PermissionPolicy,
} from "@devpit/node-core";
import { type AssistantLevel, permissionLevel } from "@devpit/protocol";
import type { Command } from "../context.ts";
import { answersLevel } from "../local-settings.ts";

const NAMES = LEVELS.join(" | ");
const USAGE = `Usage: devpit-node permissions [show | default LEVEL | ceiling LEVEL | assistant-answers [deny|reads|chat]]
Levels, lowest first: ${NAMES}`;

/** What each level means, its risk included, in plain words. */
const ANSWERS: Record<AssistantLevel, string> = {
  deny: "Only you answer permission prompts: the Assistant's answers are refused.",
  reads:
    "The Assistant may answer permission prompts for you in sessions of its chains: no to any, and yes only to commands that read files in the session's folder (not git). Everything else still comes to you.",
  chat: `The Assistant may also approve what you say yes to in the chat, after the prompt showed: a file read outside the session's folder, an edit in it, tests, a commit, and the plain commands this node knows. One message may answer several prompts that showed before it.
In sessions it did not start, yours and other agents', it answers only so, a no included.
The risk: this computer cannot see your chat. It takes devpit Agents' word that you said yes, and a test or a commit runs code the session may have written.
Pushes, pull requests, deploys, production, deletions, root, secrets and any command the node does not know still come to you.`,
};

export const permissionsCommand: Command = async (args, ctx) => {
  const [action, value, ...rest] = args;
  const policy = new PermissionPolicy(ctx.paths.permissions);
  const current = await policy.get();
  const answers = new AssistantAnswers(ctx.paths.assistantAnswers);
  if (action === undefined || action === "show") {
    ctx.out(`default  ${current.default} (${CLI_MODE[current.default]})`);
    ctx.out(`ceiling  ${current.ceiling} (${CLI_MODE[current.ceiling]})`);
    ctx.out(`assistant-answers  ${await answers.level()}`);
    return 0;
  }
  if (action === "assistant-answers") {
    const level = value === undefined ? undefined : answersLevel(value);
    if (rest.length || (value !== undefined && !level)) {
      ctx.err(USAGE);
      return 2;
    }
    if (level) await answers.set(level);
    ctx.out(ANSWERS[await answers.level()]);
    return 0;
  }
  const level = permissionLevel.safeParse(value);
  if (
    (action !== "default" && action !== "ceiling") ||
    !level.success ||
    level.data === "read-only"
  ) {
    ctx.err(USAGE);
    return 2;
  }
  // Pulling the ceiling below the default pulls the default down with it: a revoke is never refused.
  const lowersDefault = action === "ceiling" && above(current.default, level.data);
  const next =
    action === "ceiling"
      ? { default: lowersDefault ? level.data : current.default, ceiling: level.data }
      : { ...current, default: level.data };
  try {
    await policy.set(next);
  } catch (error) {
    if (!(error instanceof PermissionError)) throw error;
    ctx.err(error.message);
    return 1;
  }
  ctx.out(
    action === "default"
      ? `Default: ${level.data}, for sessions started from now on.`
      : `Ceiling: ${level.data}. Running sessions above it end; new ones past it are refused.`,
  );
  if (lowersDefault) ctx.out(`Default: ${level.data} too, since it cannot go past the ceiling.`);
  return 0;
};
