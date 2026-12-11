import { type PermissionLevel, permissionLevel } from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** The CLI permission mode each level runs in. */
export const CLI_MODE: Record<PermissionLevel, string> = {
  "read-only": "plan",
  ask: "manual",
  default: "acceptEdits",
  auto: "auto",
  full: "bypassPermissions",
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

export type Permissions = { default: PermissionLevel; ceiling: PermissionLevel };

const stored = z.object({
  default: permissionLevel.default("default"),
  ceiling: permissionLevel.default("default"),
});

export class PermissionError extends Error {
  constructor(
    message: string,
    readonly code: "permission_mode_refused" | "permission_mode_unsupported",
  ) {
    super(message);
  }
}

/**
 * The operator's permission levels for this node's sessions (0600, local): the
 * one a session gets when the cloud names none, and the highest it may name.
 * Both are `default` until the operator changes them.
 */
export class PermissionPolicy {
  constructor(private readonly path: string) {}

  /** Read on every call; a missing or unreadable file is the most careful setting. */
  async get(): Promise<Permissions> {
    const parsed = stored.safeParse((await readJson(this.path).catch(() => undefined)) ?? {});
    return parsed.success ? parsed.data : { default: "default", ceiling: "default" };
  }

  async set(next: Permissions): Promise<void> {
    if (above(next.default, next.ceiling)) {
      throw new PermissionError(
        `The default (${next.default}) cannot go past the ceiling (${next.ceiling}).`,
        "permission_mode_refused",
      );
    }
    await writePrivateFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
  }

  /**
   * The level a session runs at: the one asked, else the node's default.
   * One past the ceiling, or that the CLI does not offer, is refused: never lowered.
   */
  async resolve(asked: PermissionLevel | undefined, modes: string[]): Promise<PermissionLevel> {
    const policy = await this.get();
    const level = asked ?? policy.default;
    if (above(level, policy.ceiling)) {
      throw new PermissionError(
        `This node allows sessions up to "${policy.ceiling}", not "${level}". The operator can raise it with \`devpit-node permissions ceiling ${level}\`.`,
        "permission_mode_refused",
      );
    }
    if (!modes.includes(CLI_MODE[level])) {
      throw new PermissionError(
        `The installed Claude Code does not offer the "${CLI_MODE[level]}" mode that "${level}" needs.`,
        "permission_mode_unsupported",
      );
    }
    return level;
  }
}

/**
 * The permission modes `claude --help` lists for `--permission-mode`. When none
 * can be read, only acceptEdits, the mode sessions always ran in.
 */
export function permissionModes(help: string): string[] {
  const at = help.indexOf("--permission-mode");
  const choices = at < 0 ? undefined : /\(choices:([^)]*)\)/.exec(help.slice(at, at + 800));
  const modes = choices?.[1]
    ? [...choices[1].matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1] ?? "")
    : [];
  return modes.length ? modes : ["acceptEdits"];
}

const consent = z.object({ allowed: z.boolean() });

/**
 * The operator's consent, on the node only, to the Assistant answering
 * permission prompts on their behalf (`devpit-node permissions
 * assistant-answers allow|deny`). Off unless the file says so.
 */
export class AssistantAnswers {
  constructor(private readonly path: string) {}

  /** Read on every answer, so `deny` applies at once. */
  async allowed(): Promise<boolean> {
    const parsed = consent.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success && parsed.data.allowed;
  }

  async set(allowed: boolean): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify({ allowed }, null, 2)}\n`);
  }
}
