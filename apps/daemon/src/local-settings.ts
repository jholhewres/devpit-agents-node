import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  AllowList,
  AssistantAnswers,
  above,
  Ceilings,
  type CliServersChoice,
  ceilingOf,
  changeConfig,
  claudeConfigDir,
  commandLine,
  computer,
  FOLDER_MODES,
  type FolderMode,
  FolderTrust,
  isProfileName,
  LEVELS,
  loadConfig,
  MAX_PROFILES,
  McpCommands,
  McpReads,
  OutsideFoldersConsent,
  ownEntry,
  ownProfile,
  PermissionPolicy,
  ProjectAccounts,
  profileFolders,
  SecretStore,
  SettingSources,
  shellQuote,
  sourceChoice,
  TerminalInputConsent,
  tryCanonical,
} from "@devpit/node-core";
import {
  type AssistantLevel,
  assistantLevel,
  type Limits,
  limits,
  type PermissionLevel,
  permissionLevel,
} from "@devpit/protocol";
import { AutoUpdateConsent } from "./auto-update.ts";
import type { CommandContext } from "./context.ts";
import { sayExposed } from "./exposed.ts";
import { IN_SESSION, opensMore } from "./in-session.ts";

/**
 * The settings only this computer changes (ADR-0003): `config` and the local
 * screen read and set them here, and the node's own stores check each one.
 */
export type LocalSettings = {
  folders: string[];
  /** The person's common folders are open too; off, only `folders` are. */
  "folders.automatic": boolean;
  /** What opens besides `folders`: nothing, the common ones, or any of the computer. */
  "folders.mode": FolderMode;
  /** The web is told the paths of used folders that are not open, not only how many. */
  "folders.suggest-outside": boolean;
  "permissions.default": PermissionLevel;
  "permissions.ceiling": PermissionLevel;
  /** What is still to be chosen here: never chosen, or a level that is gone. */
  "access.unchosen": ("folders" | "permissions" | "outdated")[];
  "assistant-answers": AssistantLevel;
  "terminal-input": boolean;
  "setting-sources": "user" | "all";
  /** Folders whose own account and address sessions use, accepted as they are now. */
  "project-accounts": string[];
  "trusted-folders": string[];
  /** Claude Code's config dir; null is its own default. */
  "claude-profile": string | null;
  /** Others agents may run with, each `NAME=FOLDER`. */
  "claude-profiles": string[];
  /** The most this computer runs at once; the web may only choose less. */
  "limits.sessions": number;
  "limits.turns": number;
  "limits.extractions": number;
  "auto-update": boolean;
  "mcp.cli-servers": boolean;
  /** `new`: on once this computer is connected, unless turned off before. */
  "mcp.cli-servers.choice": CliServersChoice | "new";
  /** Whether agents read the skills of the CLI's profile, where its servers are on. */
  "mcp.cli-skills": boolean;
  "mcp.origins": string[];
  /** Tools of other MCP servers sessions call without asking, by their whole names. */
  "mcp.reads": string[];
  /** Those they asked about of late, which could be added. */
  "mcp.reads.asked": string[];
  /** Added with `devpit-node mcp allow`, where the whole command line is seen. */
  "mcp.commands": string[];
  /** Names only. */
  secrets: string[];
};

/**
 * Whether this home was never paired, nor its MCP servers settled: the name is kept from the
 * first pairing on, also once unpaired. Not for what runs in a session, which opens nothing.
 */
export const isNew = ({ paths, env }: CommandContext): boolean =>
  !env.DEVPIT_SESSION_ID &&
  ![paths.settings, paths.credentials].some((file) => existsSync(file)) &&
  McpCommands.untold(paths.mcpCommands);

const mcp = ({ paths }: CommandContext) => new McpCommands(paths.mcpCommands);

/** How each setting is read, on its own: one file the node refuses hides no other. */
export const READERS: {
  [K in keyof LocalSettings]: (ctx: CommandContext) => Promise<LocalSettings[K]>;
} = {
  folders: async ({ paths }) => {
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    return list.listed();
  },
  "folders.automatic": async ({ paths }) => {
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    return list.automatic;
  },
  "folders.mode": async ({ paths }) => {
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    return list.mode;
  },
  "access.unchosen": async ({ paths }) => {
    const outdated = await new PermissionPolicy(paths.permissions).outdated();
    return [
      ...(existsSync(paths.allowlist) ? [] : ["folders" as const]),
      ...(existsSync(paths.permissions) && !outdated ? [] : ["permissions" as const]),
      ...(outdated ? ["outdated" as const] : []),
    ];
  },
  "folders.suggest-outside": ({ paths }) =>
    new OutsideFoldersConsent(paths.folderSuggestions).allowed(),
  "permissions.default": async ({ paths }) =>
    (await new PermissionPolicy(paths.permissions).get()).default,
  "permissions.ceiling": async ({ paths }) =>
    (await new PermissionPolicy(paths.permissions).get()).ceiling,
  "assistant-answers": ({ paths }) => new AssistantAnswers(paths.assistantAnswers).level(),
  "terminal-input": ({ paths }) => new TerminalInputConsent(paths.terminal).allowed(),
  "setting-sources": ({ paths }) => new SettingSources(paths.sources).get(),
  "project-accounts": ({ paths }) => new ProjectAccounts(paths.projectAccounts).list(),
  "trusted-folders": ({ paths }) => new FolderTrust(paths.trustedFolders).list(),
  "claude-profile": async ({ paths }) => (await loadConfig(paths.config)).claudeConfigDir ?? null,
  "claude-profiles": async ({ paths }) =>
    Object.entries((await loadConfig(paths.config)).claudeProfiles ?? {}).map(
      ([name, dir]) => `${name}=${dir}`,
    ),
  "limits.sessions": async ({ paths }) => (await new Ceilings(paths.ceilings).get()).maxSessions,
  "limits.turns": async ({ paths }) => (await new Ceilings(paths.ceilings).get()).maxTurns,
  "limits.extractions": async ({ paths }) =>
    (await new Ceilings(paths.ceilings).get()).maxExtractions,
  "auto-update": ({ paths }) => new AutoUpdateConsent(paths.updates).allowed(),
  "mcp.cli-servers": (ctx) => mcp(ctx).cliServersAllowed(),
  "mcp.cli-servers.choice": async (ctx) => (isNew(ctx) ? "new" : await mcp(ctx).cliServersChoice()),
  "mcp.cli-skills": async (ctx) => (await mcp(ctx).cliServersChoice()) === "on",
  "mcp.origins": (ctx) => mcp(ctx).origins(),
  "mcp.reads": ({ paths }) => new McpReads(paths.mcpReads).list(),
  "mcp.reads.asked": ({ paths }) => new McpReads(paths.mcpReads).offered(),
  "mcp.commands": async (ctx) => (await mcp(ctx).list()).map(commandLine),
  secrets: ({ paths, err }) => new SecretStore(paths.secrets, sayExposed(err)).names(),
};

export async function readSettings(ctx: CommandContext): Promise<LocalSettings> {
  const read = Object.entries(READERS).map(async ([key, reader]) => [key, await reader(ctx)]);
  return Object.fromEntries(await Promise.all(read)) as LocalSettings;
}

/** Why the Claude Code profile agents run with, named or the default, cannot be used; undefined when it can. */
export async function profileProblem({ env }: CommandContext): Promise<string | undefined> {
  try {
    await ownProfile(claudeConfigDir(env));
    // The default profile keeps this one beside its folder.
    if (!env.CLAUDE_CONFIG_DIR) await ownEntry(join(env.HOME || homedir(), ".claude.json"));
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

export type Changed = { ok: true; note?: string } | { ok: false; reason: string };

const no = (reason: string): Changed => ({ ok: false, reason });

/** The real path of a folder that, added, opens keys or logins to agents: a person is told before. */
export function opensLogins({ env, paths }: CommandContext, folder: string): string | undefined {
  if (!isAbsolute(folder)) return undefined;
  const list = new AllowList(paths.allowlist, paths.home, env.HOME || homedir(), undefined, () =>
    profileFolders(paths.config, env),
  );
  const found = list.validate(folder);
  // One that is refused is not asked about.
  if (!found.ok) return undefined;
  try {
    return list.keepsLogins(found.path) ? found.path : undefined;
  } catch {
    // Which folders have an account in them cannot be read.
    return found.path;
  }
}

/** What a terminal says once such a folder was added. */
export const careful = (path: string): string =>
  `Careful: this folder is known to keep keys or logins, and agents may now read and change them. To undo: devpit-node folders remove ${shellQuote(path)}`;

/** How far the Assistant may approve; `allow` is what plain reads were called before. */
export const answersLevel = (value: string): AssistantLevel | undefined =>
  value === "allow" ? "reads" : assistantLevel.safeParse(value).data;

/** `allow` or `deny`, as the node's other commands say it. */
async function consent(value: string, set: (allowed: boolean) => Promise<void>): Promise<Changed> {
  if (value !== "allow" && value !== "deny") return no("The value is allow or deny.");
  await set(value === "allow");
  return { ok: true };
}

/** A limit of this computer: a number, or `default` for the one worked out from it. */
async function ceiling(
  { paths }: CommandContext,
  limit: keyof Limits,
  value: string,
): Promise<Changed> {
  const set = value === "default" ? undefined : Number(value);
  if (!limits.shape[limit].safeParse(set).success && set !== undefined)
    return no(
      `A limit is a whole number from 1 to ${limit === "maxExtractions" ? 8 : 64}, or default.`,
    );
  const ceilings = new Ceilings(paths.ceilings);
  await ceilings.set(limit, set);
  const own = ceilingOf(computer())[limit];
  return set !== undefined && set > own
    ? { ok: true, note: `More than the ${own} this computer is thought to take.` }
    : { ok: true };
}

type Change = (ctx: CommandContext, value: string) => Promise<Changed>;

const CHANGES: Record<string, Change> = {
  "folders.add": async ({ paths }, value) => {
    // The screen has no folder of its own to be relative to.
    if (!isAbsolute(value)) return no("A folder is an absolute path.");
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    const added = await list.add(value);
    return added.ok
      ? { ok: true, note: "Sessions in it load its own settings, hooks and MCP servers." }
      : no(added.reason);
  },
  "folders.remove": async ({ paths }, value) => {
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    if (!(await list.remove(value))) return no("That folder is not in the list.");
    await new FolderTrust(paths.trustedFolders).distrust(tryCanonical(value) ?? value);
    return { ok: true };
  },
  "folders.automatic": ({ paths }, value) =>
    consent(value, (on) => new AllowList(paths.allowlist, paths.home).setAutomatic(on)),
  "folders.mode": async ({ paths }, value) => {
    const mode = FOLDER_MODES.find((each) => each === value);
    if (!mode) return no(`The value is one of ${FOLDER_MODES.join(", ")}.`);
    await new AllowList(paths.allowlist, paths.home).setMode(mode);
    return { ok: true };
  },
  "folders.suggest-outside": ({ paths }, value) =>
    consent(value, (on) => new OutsideFoldersConsent(paths.folderSuggestions).set(on)),
  "permissions.default": async ({ paths }, value) => {
    const level = permissionLevel.safeParse(value);
    if (!level.success || level.data === "read-only")
      return no(`A level is one of ${LEVELS.join(", ")}.`);
    const policy = new PermissionPolicy(paths.permissions);
    const current = await policy.get();
    if (above(level.data, current.ceiling)) return no("The default cannot go past the ceiling.");
    await policy.set({ ...current, default: level.data });
    return { ok: true };
  },
  "permissions.ceiling": async ({ paths }, value) => {
    const level = permissionLevel.safeParse(value);
    if (!level.success || level.data === "read-only")
      return no(`A level is one of ${LEVELS.join(", ")}.`);
    const policy = new PermissionPolicy(paths.permissions);
    const current = await policy.get();
    // Lowering it takes the default down too: a revoke is never refused.
    const lowers = above(current.default, level.data);
    await policy.set({ default: lowers ? level.data : current.default, ceiling: level.data });
    return {
      ok: true,
      ...(lowers ? { note: `The default is ${level.data} too, as it cannot go past it.` } : {}),
    };
  },
  // What a session has when nobody chose, and the most it may have: one choice for both.
  "permissions.level": async ({ paths }, value) => {
    const level = LEVELS.find((each) => each === value);
    if (!level) return no(`A level is one of ${LEVELS.join(", ")}.`);
    const policy = new PermissionPolicy(paths.permissions);
    await policy.set({ default: level, ceiling: level });
    return { ok: true };
  },
  "assistant-answers": async ({ paths }, value) => {
    const level = answersLevel(value);
    if (!level) return no(`The value is one of ${assistantLevel.options.join(", ")}.`);
    await new AssistantAnswers(paths.assistantAnswers).set(level);
    return { ok: true };
  },
  "terminal-input": ({ paths }, value) =>
    consent(value, (allowed) => new TerminalInputConsent(paths.terminal).set(allowed)),
  "setting-sources": async ({ paths }, value) => {
    const choice = sourceChoice.safeParse(value);
    if (!choice.success) return no("The value is user or all.");
    await new SettingSources(paths.sources).set(choice.data);
    return { ok: true };
  },
  "project-accounts.add": async ({ paths }, value) => {
    if (!isAbsolute(value)) return no("A folder is an absolute path.");
    const folder = tryCanonical(value);
    if (!folder) return no(`The folder does not exist: ${value}`);
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    if (!list.check(folder).ok) return no("Sessions do not open in that folder.");
    const used = await new ProjectAccounts(paths.projectAccounts).accept(folder);
    if (!used.length) return no("That folder's settings set no account or address.");
    const names = used.map(({ name, file }) => `${name} (${file})`).join(", ");
    return { ok: true, note: `Sessions opened there from now on use its ${names}.` };
  },
  "project-accounts.remove": async ({ paths }, value) =>
    (await new ProjectAccounts(paths.projectAccounts).remove(value))
      ? { ok: true, note: "A session that is open goes on until it ends." }
      : no("That folder was not accepted."),
  "trusted-folders.add": async ({ paths }, value) => {
    if (!isAbsolute(value)) return no("A folder is an absolute path.");
    const folder = tryCanonical(value);
    if (!folder) return no(`The folder does not exist: ${value}`);
    const list = new AllowList(paths.allowlist, paths.home);
    await list.load();
    if (!list.check(folder).ok) return no("Sessions do not open in that folder.");
    await new FolderTrust(paths.trustedFolders).add(folder);
    return {
      ok: true,
      note: "Sessions opened in it from now on load its settings, hooks and MCP servers.",
    };
  },
  "trusted-folders.remove": async ({ paths }, value) =>
    (await new FolderTrust(paths.trustedFolders).remove(value))
      ? { ok: true, note: "A session that is open goes on until it ends." }
      : no("That folder was not trusted here."),
  "claude-profile": async ({ paths }, value) => {
    if (value !== "default" && !isAbsolute(value))
      return no("A profile is an absolute folder, or default.");
    // Claude Code runs the hooks this folder's settings name.
    if (value !== "default") {
      try {
        if (!(await ownProfile(value))) return no(`The folder does not exist: ${value}`);
      } catch (error) {
        return no((error as Error).message);
      }
    }
    await changeConfig(paths.config, {
      claudeConfigDir: value === "default" ? undefined : value,
      claudeDefault: undefined,
    });
    return {
      ok: true,
      note: "It applies when the node starts again. Agents begin new conversations in another profile.",
    };
  },
  "claude-profiles.add": async ({ paths, env }, value) => {
    const at = value.indexOf("=");
    const [name, dir] = [value.slice(0, at), value.slice(at + 1)];
    if (at < 1 || !isAbsolute(dir))
      return no("A named profile is NAME=FOLDER, an absolute folder.");
    if (!isProfileName(name))
      return no("A name has letters, digits, dots and dashes, at most 64, and is not default.");
    try {
      if (!(await ownProfile(dir))) return no(`The folder does not exist: ${dir}`);
    } catch (error) {
      return no((error as Error).message);
    }
    if (resolve(dir) === claudeConfigDir(env)) return no("That is the default profile already.");
    const { claudeProfiles: named = {}, claudeCommands = {} } = await loadConfig(paths.config);
    if (Object.hasOwn(claudeCommands, name)) return no("There is an account of that name already.");
    if (!Object.hasOwn(named, name) && Object.keys(named).length >= MAX_PROFILES)
      return no(`At most ${MAX_PROFILES} profiles.`);
    await changeConfig(paths.config, { claudeProfiles: { ...named, [name]: resolve(dir) } });
    return { ok: true };
  },
  "claude-profiles.remove": async ({ paths }, value) => {
    // As it is listed, or its name alone.
    const name = value.split("=", 1)[0] ?? "";
    const config = await loadConfig(paths.config);
    const { [name]: gone, ...left } = config.claudeProfiles ?? {};
    if (gone === undefined) return no("There is no profile of that name.");
    const { [name]: command, ...claudeCommands } = config.claudeCommands ?? {};
    if (command && config.claudeDefault === name)
      return no("Choose another default account first.");
    await changeConfig(paths.config, { claudeProfiles: left, claudeCommands });
    return { ok: true, note: "A session that runs with it goes on until it ends." };
  },
  "limits.sessions": (ctx, value) => ceiling(ctx, "maxSessions", value),
  "limits.turns": (ctx, value) => ceiling(ctx, "maxTurns", value),
  "limits.extractions": (ctx, value) => ceiling(ctx, "maxExtractions", value),
  "auto-update": ({ paths }, value) =>
    consent(value, (allowed) => new AutoUpdateConsent(paths.updates).set(allowed)),
  "mcp.cli-servers": ({ paths }, value) =>
    consent(value, (allowed) => new McpCommands(paths.mcpCommands).setCliServers(allowed)),
  "mcp.cli-skills": ({ paths }, value) =>
    consent(value, (allowed) => new McpCommands(paths.mcpCommands).setCliSkills(allowed)),
  "mcp.origins.add": async ({ paths }, value) =>
    (await new McpCommands(paths.mcpCommands).allowOrigin(value))
      ? { ok: true }
      : no("Not an http(s) origin."),
  "mcp.origins.remove": async ({ paths }, value) =>
    (await new McpCommands(paths.mcpCommands).removeOrigin(value))
      ? { ok: true }
      : no("That origin is not in the list."),
  "mcp.reads.add": async ({ paths }, value) => {
    const refused = await new McpReads(paths.mcpReads).add(value);
    if (refused === "name") return no("A tool is its whole name: mcp__SERVER__TOOL.");
    if (refused === "changes")
      return no("That tool's name says that it changes something, so sessions go on asking.");
    return refused ? no("The list is full.") : { ok: true };
  },
  "mcp.reads.remove": async ({ paths }, value) =>
    (await new McpReads(paths.mcpReads).remove(value))
      ? { ok: true, note: "Sessions ask about it again, those open too." }
      : no("That tool is not in the list."),
  "mcp.commands.remove": async ({ paths }, value) => {
    const store = new McpCommands(paths.mcpCommands);
    const found = (await store.list()).find((c) => commandLine(c) === value);
    return found && (await store.remove(found))
      ? { ok: true }
      : no("That command is not in the list.");
  },
};

export const SETTING_KEYS = Object.keys(CHANGES);

/** Changes one setting; every refusal says why. */
export async function changeSetting(
  ctx: CommandContext,
  key: string,
  value: string,
): Promise<Changed> {
  const change = Object.hasOwn(CHANGES, key) ? CHANGES[key] : undefined;
  if (!change) return no(`No such setting. They are: ${SETTING_KEYS.join(", ")}.`);
  if (await opensMore(ctx, key, value)) return no(IN_SESSION);
  return change(ctx, value);
}
