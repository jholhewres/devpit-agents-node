import { above, PermissionPolicy } from "@devpit/node-core";
import { permissionLevel } from "@devpit/protocol";
import type { CommandContext } from "./context.ts";

/** What opens or trusts more is for the person at this computer, not for what runs in a session. */
export const IN_SESSION = "Run this in a terminal of your own, not in a session.";

/** Settings whose every value may open more. */
const ALWAYS = /^(?:claude-profile|claude-profiles\.add|.+\.add)$/;
/** Those that open more when turned on. */
const ON = new Set([
  "folders.automatic",
  "folders.suggest-outside",
  "terminal-input",
  "mcp.cli-servers",
]);

/**
 * Whether a session asks for more than its computer gives. It keeps what a CLI is told
 * to do from being done: a command that hides where it runs is the level's to stop.
 */
export async function opensMore(
  { env, paths }: CommandContext,
  key: string,
  value: string,
): Promise<boolean> {
  if (!env.DEVPIT_SESSION_ID) return false;
  if (ALWAYS.test(key)) return true;
  if (ON.has(key)) return value !== "deny";
  if (key === "folders.mode") return value !== "list";
  if (key === "setting-sources") return value !== "user";
  if (key === "assistant-answers") return value !== "deny";
  if (!key.startsWith("permissions.")) return false;
  const level = permissionLevel.safeParse(value);
  if (!level.success) return false;
  const now = await new PermissionPolicy(paths.permissions).get();
  return above(level.data, key === "permissions.ceiling" ? now.ceiling : now.default);
}

/** The same of a command line, for those with a way of their own to change a setting. */
export async function commandOpensMore(ctx: CommandContext, args: string[]): Promise<boolean> {
  if (!ctx.env.DEVPIT_SESSION_ID) return false;
  const [command = "", action = "", value = ""] = args;
  if (command === "screen" || (command === "pair" && args.includes("--screen"))) return true;
  if (command === "mcp")
    return (
      ["allow", "allow-origin"].includes(action) || (action === "cli-servers" && value === "allow")
    );
  if (command === "secrets") return ["set", "allow"].includes(action);
  if (command === "terminal") return value === "allow";
  if (command === "approvals") return action === "trust-key";
  if (command === "settings") return value === "all";
  if (command === "permissions" && value)
    return opensMore(ctx, action === "assistant-answers" ? action : `permissions.${action}`, value);
  return false;
}
