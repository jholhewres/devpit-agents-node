import { above, Ceilings, PermissionPolicy } from "@devpit/node-core";
import { permissionLevel } from "@devpit/protocol";
import type { CommandContext } from "./context.ts";

/** What opens or trusts more is for the person at this computer, not for what runs in a session. */
export const IN_SESSION = "Run this in a terminal of your own, not in a session.";

/** Settings whose every value may open more. */
const ALWAYS = /^(?:claude-profile|claude-profiles\..+|.+\.add)$/;
/** Those that open more when turned on. */
const ON = new Set([
  "folders.automatic",
  "folders.suggest-outside",
  "terminal-input",
  "mcp.cli-servers",
  "mcp.cli-skills",
]);

const LIMITS: Record<string, "maxSessions" | "maxTurns" | "maxExtractions"> = {
  "limits.sessions": "maxSessions",
  "limits.turns": "maxTurns",
  "limits.extractions": "maxExtractions",
};
/** What only says, stops or takes back, or changes settings one by one, each judged above. */
const HARMLESS = new Set([
  ...["config", "diagnose", "doctor", "folders", "run", "service", "status", "unpair"],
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
  const limit = LIMITS[key];
  if (limit) return !(Number(value) <= (await new Ceilings(paths.ceilings).get())[limit]);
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
  if (command === "mcp")
    return (
      ["allow", "allow-origin"].includes(action) ||
      (["cli-servers", "cli-skills"].includes(action) && value === "allow")
    );
  if (command === "secrets") return ["set", "allow"].includes(action);
  if (command === "terminal") return value === "allow";
  if (command === "approvals") return action === "trust-key";
  if (command === "settings") return value === "all";
  if (command === "permissions" && value)
    return opensMore(ctx, action === "assistant-answers" ? action : `permissions.${action}`, value);
  if (command === "permissions") return false;
  if (command === "login" || command === "update") return !args.includes("--check");
  // It keeps the PATH and the account of who asks.
  if (command === "service") return ["install", "to-app", "from-app"].includes(action);
  if (command === "team") return !["", "status", "disable"].includes(action);
  // Another account of devpit Agents, a page that changes all, or a command not known here.
  return !HARMLESS.has(command);
}
