import type { PermissionLevel } from "@devpit/protocol";

// Apart from `permissions.ts`: the guard runs before every tool call, so it loads no more than this.

/**
 * The level of a mode a running session may be switched to, by the names its
 * hooks give them. Not `plan`: the agent enters it by itself, and the CLI holds
 * it. Not `bypassPermissions`: no session is switched to it.
 */
const SWITCHED: Record<string, PermissionLevel> = {
  default: "ask",
  manual: "ask",
  acceptEdits: "default",
  auto: "auto",
};

const RANK: Record<PermissionLevel, number> = {
  "read-only": 0,
  ask: 1,
  default: 2,
  auto: 3,
  full: 4,
};

/** Whether `level` goes past `ceiling`. */
export const above = (level: PermissionLevel, ceiling: PermissionLevel) =>
  RANK[level] > RANK[ceiling];

/**
 * The level a session is at once its operator switched the CLI to `mode`, never
 * past the node's ceiling; undefined when that changes nothing.
 */
export function switched(
  level: PermissionLevel,
  mode: unknown,
  ceiling: PermissionLevel,
): PermissionLevel | undefined {
  const asked = typeof mode === "string" && Object.hasOwn(SWITCHED, mode) ? SWITCHED[mode] : level;
  if (!asked) return undefined;
  const next = above(asked, ceiling) ? ceiling : asked;
  return next === level ? undefined : next;
}

/** No session only reads: one asked for that is a whole one that asks before it acts. */
export const wholeLevel = (level: PermissionLevel): PermissionLevel =>
  level === "read-only" ? "ask" : level;

/** The level `value` names, if it is one. */
export const asLevel = (value: unknown): PermissionLevel | undefined =>
  typeof value === "string" && Object.hasOwn(RANK, value)
    ? wholeLevel(value as PermissionLevel)
    : undefined;
