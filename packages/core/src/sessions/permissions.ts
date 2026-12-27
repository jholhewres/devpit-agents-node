import {
  type AssistantLevel,
  assistantLevel,
  type PermissionLevel,
  permissionLevel,
} from "@devpit/protocol";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";
import { above, wholeLevel } from "./levels.ts";

export { above, wholeLevel } from "./levels.ts";

/** The levels a person may choose. `read-only` is gone: what still names it is `ask`. */
export const LEVELS = permissionLevel.options.filter((level) => level !== "read-only");

/** The CLI permission mode each level runs in. */
export const CLI_MODE: Record<PermissionLevel, string> = {
  "read-only": "manual",
  ask: "manual",
  default: "acceptEdits",
  auto: "auto",
  full: "bypassPermissions",
};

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
    return parsed.success
      ? { default: wholeLevel(parsed.data.default), ceiling: wholeLevel(parsed.data.ceiling) }
      : { default: "default", ceiling: "default" };
  }

  /** Whether what is kept names a level that is gone, so its person is to choose another. */
  async outdated(): Promise<boolean> {
    const parsed = stored.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success && Object.values(parsed.data).includes("read-only");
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
    const level = asked ? wholeLevel(asked) : policy.default;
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

/** `allowed` is what a node from before the levels reads: for it, plain reads. */
const consent = z.object({ allowed: z.boolean(), level: assistantLevel.optional() });

/**
 * How far the operator lets the Assistant approve permission prompts for them,
 * set on the node only (`devpit-node permissions assistant-answers`): nothing,
 * plain reads, or also what they say yes to in the chat. Nothing unless the
 * file says so.
 */
export class AssistantAnswers {
  constructor(private readonly path: string) {}

  /** Read on every answer, so `deny` applies at once. */
  async level(): Promise<AssistantLevel> {
    const parsed = consent.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success && parsed.data.allowed ? (parsed.data.level ?? "reads") : "deny";
  }

  async set(level: AssistantLevel): Promise<void> {
    const kept = { allowed: level !== "deny", level };
    await writePrivateFile(this.path, `${JSON.stringify(kept, null, 2)}\n`);
  }
}
