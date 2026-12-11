import { CLI_MODE, PermissionError, PermissionPolicy } from "@devpit/node-core";
import { permissionLevel } from "@devpit/protocol";
import type { Command } from "../context.ts";

const LEVELS = permissionLevel.options.join(" | ");
const USAGE = `Usage: devpit-node permissions [show | default LEVEL | ceiling LEVEL]
Levels, lowest first: ${LEVELS}`;

export const permissionsCommand: Command = async (args, ctx) => {
  const [action, value] = args;
  const policy = new PermissionPolicy(ctx.paths.permissions);
  const current = await policy.get();
  if (action === undefined || action === "show") {
    ctx.out(`default  ${current.default} (${CLI_MODE[current.default]})`);
    ctx.out(`ceiling  ${current.ceiling} (${CLI_MODE[current.ceiling]})`);
    return 0;
  }
  const level = permissionLevel.safeParse(value);
  if ((action !== "default" && action !== "ceiling") || !level.success) {
    ctx.err(USAGE);
    return 2;
  }
  try {
    await policy.set({ ...current, [action]: level.data });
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
  return 0;
};
