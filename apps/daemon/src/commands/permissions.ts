import {
  AssistantAnswers,
  above,
  CLI_MODE,
  PermissionError,
  PermissionPolicy,
} from "@devpit/node-core";
import { permissionLevel } from "@devpit/protocol";
import type { Command } from "../context.ts";

const LEVELS = permissionLevel.options.join(" | ");
const USAGE = `Usage: devpit-node permissions [show | default LEVEL | ceiling LEVEL | assistant-answers [allow|deny]]
Levels, lowest first: ${LEVELS}`;

export const permissionsCommand: Command = async (args, ctx) => {
  const [action, value, ...rest] = args;
  const policy = new PermissionPolicy(ctx.paths.permissions);
  const current = await policy.get();
  const answers = new AssistantAnswers(ctx.paths.assistantAnswers);
  if (action === undefined || action === "show") {
    ctx.out(`default  ${current.default} (${CLI_MODE[current.default]})`);
    ctx.out(`ceiling  ${current.ceiling} (${CLI_MODE[current.ceiling]})`);
    ctx.out(`assistant-answers  ${(await answers.allowed()) ? "allow" : "deny"}`);
    return 0;
  }
  if (action === "assistant-answers") {
    if (rest.length || (value !== undefined && value !== "allow" && value !== "deny")) {
      ctx.err(USAGE);
      return 2;
    }
    if (value) await answers.set(value === "allow");
    ctx.out(
      (await answers.allowed())
        ? "The Assistant may answer permission prompts for you in sessions of its chains: yes or no, and yes only to reads (not git) and edits in the session's folder, outside tool and agent config (.git/, .claude/, CLAUDE.md, AGENTS.md). Tests, commits and everything else still come to you."
        : "Only you answer permission prompts: the Assistant's answers are refused.",
    );
    return 0;
  }
  const level = permissionLevel.safeParse(value);
  if ((action !== "default" && action !== "ceiling") || !level.success) {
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
