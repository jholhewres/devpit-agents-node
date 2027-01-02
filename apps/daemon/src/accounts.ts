import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  AllowList,
  alone,
  type ClaudeCommand,
  type CommandAccount,
  type CommandTrouble,
  changeConfig,
  checkProgram,
  claudeConfigDir,
  commandAccounts,
  exec,
  hasCommand,
  isProfileName,
  LOGIN_ENV,
  loadConfig,
  MAX_PROFILES,
  type NodeConfig,
  ownProfile,
  ProfileSkills,
  parseStatus,
  partsOf,
  probeCommand,
  profileEnv,
  profileFolders,
  putCommand,
  readJson,
  runnable,
  writePrivateFile,
} from "@devpit/node-core";
import { wordsOf } from "./command-words.ts";
import type { CommandContext } from "./context.ts";

/**
 * What a settings.json of Claude Code's has, as Claude Code reads it: an editor
 * leaves it open to its group on many computers, and it may be a link.
 */
async function readSettings(path: string): Promise<Record<string, unknown>> {
  const info = await stat(path).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return {};
  try {
    const settings: unknown = info.isFile() && JSON.parse(await readFile(path, "utf8"));
    if (settings && typeof settings === "object" && !Array.isArray(settings))
      return settings as Record<string, unknown>;
  } catch {
    // What the parser says has a piece of the file, which may be a key.
  }
  throw new Error("Its settings.json cannot be read.");
}

/** What an account of Claude Code's takes to be used, as the page says it. */
export type AccountState = "ready" | "tested" | "failed" | "untested" | "login" | "unusable";

/** One of the accounts agents may run with here. Never its key, nor who it belongs to. */
export type Account = {
  /** Empty for a default one that was never named. */
  name: string;
  folder: string;
  isDefault: boolean;
  /** The name one that was never named goes by, and is kept under once another is the default. */
  usual?: string;
  state: AccountState;
  /** Why it cannot be used, or what its last test said. */
  why?: string;
  testedAt?: number;
  /** Claude Code still has its security notes to show here: nobody said they read them. */
  notes?: true;
  /** Another provider than Anthropic: its address and models, and whether a key is kept. */
  provider?: { url: string; model?: string; fast?: string; key: boolean };
  /** The command of the person's that opens it, and whether it skips permissions, which is left out. */
  command?: { line: string; args: string; skips: boolean };
};

/** The login Claude Code says a folder has. For this computer's page alone: never the cloud, never a log. */
export type Who = { email?: string; org?: string };
/** Which login each account, and each folder that is none yet, is of. Without `who`, it was not told. */
export type Logins = {
  accounts: { name: string; who?: Who; same?: string[] }[];
  found: { folder: string; who?: Who }[];
};
/** An account by what the person knows it by. */
export type Opens = { folder: string; who?: Who };
/** What the person sees before an account is made: what it would open, or a command of that name. */
export type Look = { ok: true; opens?: Opens & { account?: string }; command?: string } | Refusal;

type Refusal = { ok: false; reason: string };
export type Done =
  | { ok: true; name?: string; note?: string }
  /** `moves`: nothing is wrong, but the account would open another folder. */
  | (Refusal & { moves?: { from: Opens; to: Opens } });
const no = (reason: string): Refusal => ({ ok: false, reason });

/** What a provider's account is made of. Without `key`, the one it has stays. */
export type ProviderChoice = { url: string; key?: string; model: string; fast?: string };

/** A login under way, or how the last one ended. */
export type Login = { name: string; state: "waiting" | "done" | "failed" };

const VARS = {
  url: "ANTHROPIC_BASE_URL",
  key: "ANTHROPIC_AUTH_TOKEN",
  model: "ANTHROPIC_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
} as const;
/** The other name Claude Code takes a key by, which some folders have. */
const API_KEY = "ANTHROPIC_API_KEY";

/** Why a command cannot open an account, and what to change. */
const TROUBLE: Record<CommandTrouble, string> = {
  windows: "On Windows a command cannot be an account yet.",
  shell: "A command needs zsh or bash as the shell of this account.",
  command:
    "Write only the command's name, or its whole path, and what goes with it in the other field. One that runs another program, such as env or sh, needs that one's whole path.",
  slow: "The command did not open in time. See in a terminal what it waits for.",
  missing: "No command of that name was found. It has to work in a new terminal.",
  path: "The command did not call Claude Code by its name. In it, write claude, and not its whole path.",
  whole: 'The command does not pass on what it is given. End its line with "$@".',
  settings:
    "The command uses --settings, which the node needs. Put those settings in its folder's settings.json.",
  relative: "The command uses a folder that depends on where it runs. Write its whole path in it.",
  option: "The command uses an option that cannot go along.",
  last: "Claude Code has to be the last thing the command runs, and only once.",
  says: "The command writes something of its own. Take that out, so that only Claude Code answers.",
  others: "The command's file can be changed by other accounts of this computer.",
  agents:
    "The command's file is in a folder your agents may change. Move it to a hidden one, such as ~/.local/bin.",
  conversation:
    "The command goes on with an old conversation. Take --continue or --resume out of it.",
};

/** The test of an account a command opens is kept by its name: its folder may be another's too. */
const testOf = (name: string) => `command:${name}`;
const markOf = ({ command, args = [], dir, file }: CommandAccount): string =>
  createHash("sha256")
    .update(JSON.stringify([command, args, dir, file]))
    .digest("hex")
    .slice(0, 32);
const shownWord = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `"${word.replaceAll(/["\\]/g, "\\$&")}"`;

const troubleOf = ({ why, option }: { why: CommandTrouble; option?: string }): string =>
  why !== "option"
    ? TROUBLE[why]
    : option
      ? `The command uses an option that cannot go along: ${option}`
      : "The command gives Claude Code more than options. Leave only the options.";

const STATUS_MS = 60_000;
/** One a command opens is asked through the person's shell: less often. */
const COMMAND_STATUS_MS = 10 * 60_000;
const LOGIN_MS = 10 * 60_000;
const TEST_MS = 60_000;

type Env = Record<string, string | undefined>;
type Status = { loggedIn?: boolean; who?: Who };
type Tested = { at: number; mark: string; ok: boolean; why?: string };

/** What was typed, as the name an account goes by: the web takes letters, digits, dots and dashes. */
export const accountName = (typed: string): string =>
  typed.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, "-");

/**
 * What Claude Code answered, in its JSON: the answer alone or, with `verbose` on in the person's
 * settings or command, a list of all it did with the answer last. Empty when it is neither.
 */
function answerOf(stdout: string): Record<string, unknown> {
  try {
    const said: unknown = JSON.parse(stdout);
    if (!Array.isArray(said)) return record(said);
    return record(said.findLast((each) => record(each).type === "result"));
  } catch {
    return {};
  }
}

/** An address a key may be sent to. */
function providerUrl(typed: string): string | undefined {
  const url = URL.parse(typed.trim());
  if (!url || url.username || url.password || url.search || url.hash) return undefined;
  const here = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && here)) return undefined;
  return url.href.replace(/\/$/, "");
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/** Whose login it is, as Claude Code's own status says: only of a login of Claude's, not of a key. */
function whoIn(stdout: string): Who | undefined {
  try {
    const { loggedIn, authMethod, email, orgName } = record(JSON.parse(stdout));
    if (loggedIn !== true || authMethod !== "claude.ai") return undefined;
    const line = (value: unknown) => text(value)?.replaceAll(/\p{C}/gu, "").trim().slice(0, 200);
    const [mail, org] = [line(email), line(orgName)];
    return mail || org ? { ...(mail ? { email: mail } : {}), ...(org ? { org } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Claude Code accounts of this computer: each a config folder of its own, with a
 * login the CLI made or another provider's key. Only this computer makes, changes or
 * removes one; the cloud is told their names and whether they work.
 */
export class Accounts {
  private readonly status = new Map<string, { at: number; told: Promise<Status> }>();
  private login: { name: string; state: Login["state"]; stop: () => void } | undefined;

  constructor(
    private readonly ctx: CommandContext,
    private readonly bin: () => string | undefined = () =>
      ctx.config.claude ?? Bun.which("claude", { PATH: ctx.env.PATH ?? "" }) ?? undefined,
  ) {}

  /** One change at a time: each reads what is there, changes it and writes it whole. */
  private alone<T>(work: () => Promise<T>): Promise<T> {
    return alone(join(this.ctx.paths.home, "accounts"), work);
  }

  private get home(): string {
    return this.ctx.env.HOME || homedir();
  }
  private get tests(): string {
    return join(this.ctx.paths.home, "account-tests.json");
  }

  /** The folder agents run in when none is chosen: what is configured now, not at this page's start. */
  private async standard(): Promise<string> {
    return resolve(
      (await loadConfig(this.ctx.paths.config)).claudeConfigDir ?? claudeConfigDir(this.ctx.env),
    );
  }

  private async folders() {
    const config = await loadConfig(this.ctx.paths.config);
    const named = config.claudeProfiles ?? {};
    const commands = commandAccounts(config);
    const chosen = config.claudeDefault;
    const byCommand = chosen && Object.hasOwn(commands, chosen) ? chosen : undefined;
    const standard = await this.standard();
    // A command may use the folder of another account: it is told by its name.
    const isDefault = (name: string, dir: string) =>
      byCommand ? name === byCommand : resolve(dir) === standard && !Object.hasOwn(commands, name);
    return { named, commands, byCommand, standard, isDefault };
  }

  async list(): Promise<Account[]> {
    const { named, commands, standard, isDefault } = await this.folders();
    const rows = Object.entries(named).map(([name, dir]) => ({
      name,
      dir: resolve(dir),
      isDefault: isDefault(name, dir),
    }));
    if (!rows.some((row) => row.isDefault))
      rows.unshift({ name: "", dir: standard, isDefault: true });
    const tests = await this.readTests();
    return Promise.all(
      rows.map(async ({ name, dir, isDefault }) => {
        const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
        const account = await (command
          ? this.lookAtCommand(name, command, isDefault, tests[testOf(name)])
          : this.look(name, dir, isDefault, tests[dir]));
        const begun = account.state === "unusable" || (await this.begun(dir, isDefault));
        return {
          ...account,
          ...(name ? {} : { usual: this.usualName(standard, named) }),
          ...(begun ? {} : { notes: true as const }),
        };
      }),
    );
  }

  /** For each account, the skills agents do not read and why. Where a link leads is not said. */
  async skills(): Promise<{ name: string; left: { name: string; out: string }[] }[]> {
    const { named, standard } = await this.folders();
    const { paths } = this.ctx;
    const list = new AllowList(paths.allowlist, paths.home, this.home, undefined, () =>
      profileFolders(paths.config, this.ctx.env),
    );
    await list.load();
    const dirs = new Map([[standard, ""]]);
    for (const [name, dir] of Object.entries(named)) dirs.set(resolve(dir), name);
    return Promise.all(
      [...dirs].map(async ([dir, name]) => ({
        name,
        left: (await new ProfileSkills(dir, (real) => list.refusesText(real)).list()).flatMap(
          ({ name, out }) => (out ? [{ name, out }] : []),
        ),
      })),
    );
  }

  /** Where Claude Code keeps, for an account, that its first screens were seen. */
  private begunFile(dir: string, isDefault: boolean): string {
    return join(this.envOf(dir, isDefault).CLAUDE_CONFIG_DIR ? dir : this.home, ".claude.json");
  }

  /** Whether they were; one whose file cannot be read is left to the CLI. */
  private async begun(dir: string, isDefault: boolean): Promise<boolean> {
    try {
      return record(await readJson(this.begunFile(dir, isDefault))).hasCompletedOnboarding === true;
    } catch {
      return true;
    }
  }

  /** The person read Claude Code's security notes here, so its first screens do not hold a session. */
  readNotes(name: string): Promise<Done> {
    return this.alone(async () => {
      const at = await this.folderOf(name);
      if (!at) return no("There is no account of that name.");
      const path = this.begunFile(at.dir, at.isDefault);
      const mark = () =>
        lstat(path).then(
          (s) => `${s.ino} ${s.size} ${s.mtimeMs}`,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          },
        );
      try {
        const before = await mark();
        const kept = await readJson(path);
        if (kept !== undefined && (!kept || typeof kept !== "object" || Array.isArray(kept)))
          throw new Error("not an object");
        const now = { ...record(kept), hasCompletedOnboarding: true };
        // Its folder may be the home: `writePrivateFile` would close that to others.
        const next = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(next, `${JSON.stringify(now, null, 2)}\n`, { mode: 0o600, flag: "wx" });
          // A Claude Code at work keeps things there too: what it just wrote is not lost.
          if ((await mark()) !== before)
            return no("Claude Code was writing in this account's file. Try again.");
          await rename(next, path);
        } finally {
          await rm(next, { force: true });
        }
      } catch {
        return no("Claude Code's own file of this account cannot be changed.");
      }
      return { ok: true, name };
    });
  }

  private async lookAtCommand(
    name: string,
    command: CommandAccount,
    isDefault: boolean,
    tested: Tested | undefined,
  ): Promise<Account> {
    const folder = resolve(command.dir);
    const { command: line, args = [], skips = false } = command;
    const row = {
      name,
      folder,
      isDefault,
      command: { line, args: args.map(shownWord).join(" "), skips },
    };
    try {
      if (!(await ownProfile(folder)))
        return { ...row, state: "unusable", why: "Its folder is not there any more." };
    } catch (error) {
      return { ...row, state: "unusable", why: (error as Error).message };
    }
    const at = tested?.mark === markOf(command) ? tested : undefined;
    if (at)
      return {
        ...row,
        testedAt: at.at,
        ...(at.why ? { why: at.why } : {}),
        state: at.ok ? "tested" : "failed",
      };
    return { ...row, state: "untested" };
  }

  private async look(
    name: string,
    folder: string,
    isDefault: boolean,
    tested: Tested | undefined,
  ): Promise<Account> {
    const row = { name, folder, isDefault };
    try {
      if (!(await ownProfile(folder)) && !isDefault)
        return { ...row, state: "unusable", why: "Its folder is not there any more." };
    } catch (error) {
      return { ...row, state: "unusable", why: (error as Error).message };
    }
    const settings = await this.settingsOf(folder).catch(() => undefined);
    if (!settings) return { ...row, state: "unusable", why: "Its settings.json cannot be read." };
    const { url, key, model, haiku } = settings;
    const at = tested?.mark === settings.mark ? tested : undefined;
    const test = at
      ? { testedAt: at.at, ...(at.why ? { why: at.why } : {}) }
      : ({} as Record<string, never>);
    if (url)
      return {
        ...row,
        ...test,
        state: !key ? "login" : at ? (at.ok ? "tested" : "failed") : "untested",
        provider: {
          url,
          key: key !== undefined,
          ...(model ? { model } : {}),
          ...(haiku && haiku !== model ? { fast: haiku } : {}),
        },
      };
    const loggedIn = await this.loggedIn(folder, isDefault);
    if (loggedIn === false) return { ...row, state: "login" };
    return { ...row, ...test, state: at ? (at.ok ? "tested" : "failed") : "ready" };
  }

  /** Of a folder's settings, those that say where it asks and as what. */
  private async settingsOf(folder: string) {
    const env = record((await readSettings(join(folder, "settings.json"))).env);
    const url = text(env[VARS.url]);
    const key = text(env[VARS.key]) ?? text(env[API_KEY]);
    const [model, haiku] = [text(env[VARS.model]), text(env[VARS.haiku])];
    const mark = createHash("sha256")
      .update(JSON.stringify([url, key, model, haiku, env[VARS.opus], env[VARS.sonnet]]))
      .digest("hex")
      .slice(0, 32);
    const keys = Object.entries(env).flatMap(([name, value]) =>
      LOGIN_ENV.test(name) && name !== VARS.url && text(value) ? [value as string] : [],
    );
    return { url, key, keys, model, haiku, mark };
  }

  private envOf(folder: string, isDefault: boolean, program?: string): Env {
    if (program) return profileEnv(this.ctx.env, folder, program);
    return isDefault && folder === claudeConfigDir(this.ctx.env)
      ? this.ctx.env
      : profileEnv(this.ctx.env, folder);
  }

  /** As the CLI's own status command says (ADR-0004), asked once a minute. */
  private asks(folder: string, isDefault: boolean, program?: string): Promise<Status> {
    const key = program ?? folder;
    const last = this.status.get(key);
    if (last && Date.now() - last.at < (program ? COMMAND_STATUS_MS : STATUS_MS)) return last.told;
    const bin = this.bin();
    if (!bin) return Promise.resolve({});
    const env = this.envOf(folder, isDefault, program);
    const told = checkProgram(env)
      .then(() =>
        exec([program ?? bin, "auth", "status", "--json"], {
          env,
          timeoutMs: program ? 45_000 : 15_000,
        }),
      )
      .then(
        ({ stdout }): Status => {
          const { loggedIn } = parseStatus(stdout);
          const who = whoIn(stdout);
          return { ...(loggedIn === undefined ? {} : { loggedIn }), ...(who ? { who } : {}) };
        },
        () => ({}),
      );
    this.status.set(key, { at: Date.now(), told });
    return told;
  }

  private async loggedIn(folder: string, isDefault: boolean): Promise<boolean | undefined> {
    return (await this.asks(folder, isDefault)).loggedIn;
  }

  /** The folder with whose login it has. One that asks another provider has none to tell. */
  private async opens(folder: string, isDefault = false): Promise<Opens> {
    const dir = resolve(folder);
    const other = (await this.settingsOf(dir).catch(() => undefined))?.url;
    const { who } = other ? {} : await this.asks(dir, isDefault);
    return { folder: dir, ...(who ? { who } : {}) };
  }

  /** Apart from the list: a command is asked in the person's shell, and nothing waits for it. */
  async logins(): Promise<Logins> {
    const { commands } = await this.folders();
    const rows = await Promise.all(
      (await this.list()).map(async ({ name, folder, isDefault, state, provider, usual }) => {
        const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
        const { home } = this.ctx.paths;
        const program = command && putCommand(home, this.ctx.env, name, command, this.bin());
        const { who }: Status =
          state === "unusable" || provider || (command && !program)
            ? {}
            : await this.asks(folder, isDefault, program);
        return { name, called: name || usual || "", who };
      }),
    );
    // The same person may be in two organizations: those are two logins.
    const mark = (who?: Who) => who?.email && JSON.stringify([who.email.toLowerCase(), who.org]);
    return {
      accounts: rows.map(({ name, called, who }) => {
        const same = rows
          .filter((other) => other.called !== called && who && mark(other.who) === mark(who))
          .map((other) => other.called);
        return { name, ...(who ? { who } : {}), ...(mark(who) && same.length ? { same } : {}) };
      }),
      found: await Promise.all((await this.found()).map((folder) => this.opens(folder))),
    };
  }

  /**
   * What the person is shown before an account is made. With a folder, whose login it has. With
   * none, that the name is of something they open already: `claude`, or a command of theirs.
   */
  async lookFirst(typed: string, given?: string): Promise<Look> {
    if (given !== undefined) {
      const dir = this.typedFolder(given);
      if (!dir) return no("Choose the folder's whole path.");
      try {
        if (!(await ownProfile(dir))) return no(`The folder does not exist: ${dir}`);
      } catch (error) {
        return no((error as Error).message);
      }
      return { ok: true, opens: await this.opens(dir) };
    }
    const name = typed.trim();
    if (name.toLowerCase() === "claude") {
      const { home } = this.ctx.paths;
      const found = await probeCommand(home, this.ctx.env, { command: "claude" });
      const dir = found.ok ? found.dir : join(this.home, ".claude");
      if (!(await ownProfile(dir).catch(() => false))) return { ok: true };
      const account = (await this.list()).find((each) => each.folder === dir && !each.command);
      return {
        ok: true,
        opens: { ...(await this.opens(dir)), ...(account?.name ? { account: account.name } : {}) },
      };
    }
    for (const command of new Set([name, name.toLowerCase()]))
      if (await hasCommand(this.ctx.env, command)) return { ok: true, command };
    return { ok: true };
  }

  private typedFolder(given: string): string | undefined {
    const path = given.trim().replace(/^~(?=\/|$)/, this.home);
    return isAbsolute(path) ? resolve(path) : undefined;
  }

  /** Folders of Claude Code's on this computer that are no account here yet. */
  async found(): Promise<string[]> {
    const { named, standard } = await this.folders();
    const known = new Set([standard, ...Object.values(named).map((dir) => resolve(dir))]);
    const entries = await readdir(this.home, { withFileTypes: true }).catch(() => []);
    return entries
      .filter((entry) => entry.isDirectory() && /^\.claude(?:[-_.].+)?$/.test(entry.name))
      .map((entry) => join(this.home, entry.name))
      .filter(
        (dir) =>
          !known.has(dir) &&
          ["settings.json", ".claude.json", ".credentials.json", "projects"].some((part) =>
            existsSync(join(dir, part)),
          ),
      )
      .sort();
  }

  /** Makes an account: in a folder of its own, or in one that is there already. */
  add(typed: string, folder?: string): Promise<Done> {
    return this.alone(() => this.addNow(typed, folder));
  }

  private async addNow(typed: string, folder?: string): Promise<Done> {
    const name = accountName(typed);
    const wrong = await this.nameProblem(name);
    if (wrong) return no(wrong);
    const { named, standard } = await this.folders();
    if (Object.keys(named).length >= MAX_PROFILES) return no(`At most ${MAX_PROFILES} accounts.`);
    const dir =
      folder === undefined
        ? resolve(join(this.home, `.claude-${name.toLowerCase()}`))
        : this.typedFolder(folder);
    if (!dir) return no("Choose the folder's whole path.");
    if (Object.values(named).some((each) => resolve(each) === dir))
      return no("That folder is an account already.");
    if (folder === undefined) {
      if (existsSync(dir))
        return no(
          `There is a folder of that name already: ${dir}. Use it as it is, or pick another name.`,
        );
      await mkdir(dir, { mode: 0o700 });
    }
    try {
      if (!(await ownProfile(dir))) return no(`The folder does not exist: ${dir}`);
    } catch (error) {
      return no((error as Error).message);
    }
    // The default one is only given its name: it is the same account.
    await this.keep({ ...named, [name]: dir }, dir === standard ? {} : undefined);
    return { ok: true, name };
  }

  private async nameProblem(name: string): Promise<string | undefined> {
    if (!isProfileName(name))
      return "A name has letters, digits, dots and dashes, at most 64, and is not default.";
    const { named } = await this.folders();
    return Object.keys(named).some((each) => each.toLowerCase() === name.toLowerCase())
      ? "There is an account of that name already."
      : undefined;
  }

  private keep(claudeProfiles: Record<string, string>, more: Partial<NodeConfig> = {}) {
    return changeConfig(this.ctx.paths.config, { claudeProfiles, ...more });
  }

  /** What opens each account that a command does, with one changed, or none with `undefined`. */
  private async commandsWith(name: string, command: ClaudeCommand | undefined) {
    const { [name]: _, ...left } = (await loadConfig(this.ctx.paths.config)).claudeCommands ?? {};
    return { claudeCommands: command ? { ...left, [name]: command } : left };
  }

  private async folderOf(name: string) {
    const { named, commands, byCommand, standard, isDefault } = await this.folders();
    const dir =
      name === "" && !byCommand ? standard : Object.hasOwn(named, name) ? named[name] : undefined;
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    return dir
      ? {
          dir: resolve(dir),
          isDefault: name === "" || isDefault(name, dir),
          ...(command ? { command } : {}),
        }
      : undefined;
  }

  /**
   * Makes an account of a command the person uses already, or has one opened by another.
   * It is run once first, with nothing asked of Claude Code: one that does not pass on what
   * it is given is not kept. What the command does is its person's: it is never read. Unless
   * `agreed`, one that would open another folder than it did is told of, and not kept.
   */
  setCommand(
    typed: string,
    line: string,
    args: string,
    isNew: boolean,
    agreed = true,
  ): Promise<Done> {
    return this.alone(() => this.setCommandNow(typed, line, args, isNew, agreed));
  }

  private async setCommandNow(
    typed: string,
    line: string,
    more: string,
    isNew: boolean,
    agreed: boolean,
  ): Promise<Done> {
    const name = isNew ? accountName(typed) : typed;
    const { named, commands, byCommand } = await this.folders();
    const wrong = isNew ? await this.nameProblem(name) : undefined;
    if (wrong) return no(wrong);
    if (!isNew && !Object.hasOwn(commands, name)) return no("There is no account of that name.");
    if (isNew && Object.keys(named).length >= MAX_PROFILES)
      return no(`At most ${MAX_PROFILES} accounts.`);
    const args = more.trim() ? wordsOf(more) : [];
    if (!args || args.length > 32) return no("That is not a whole command.");
    const typedCommand = { command: line.trim(), ...(args.length ? { args } : {}) };
    const found = await probeCommand(this.ctx.paths.home, this.ctx.env, typedCommand);
    if (!found.ok) return no(troubleOf(found));
    try {
      if (!(await ownProfile(found.dir)))
        return no(
          "The command's folder is not there yet. Open it once in a terminal, and try again.",
        );
    } catch (error) {
      return no((error as Error).message);
    }
    const before = isNew ? undefined : named[name];
    if (before && !agreed && resolve(before) !== found.dir)
      return {
        ...no("The command opens another folder now."),
        moves: { from: await this.opens(before), to: await this.opens(found.dir) },
      };
    const command = {
      ...typedCommand,
      ...(found.file ? { file: found.file } : {}),
      ...(found.skips ? { skips: true } : {}),
    };
    putCommand(this.ctx.paths.home, this.ctx.env, name, { ...command, dir: found.dir }, this.bin());
    await this.keep(
      { ...named, [name]: found.dir },
      {
        ...(await this.commandsWith(name, command)),
        ...(byCommand === name ? { claudeConfigDir: found.dir } : {}),
      },
    );
    // Changed or not, it is asked again whether it answers.
    const { [testOf(name)]: _, ...tests } = await this.readTests();
    await writePrivateFile(this.tests, `${JSON.stringify(tests)}\n`);
    return { ok: true as const, name };
  }

  /** Has an account ask another provider, with a key that stays in its folder. */
  setProvider(name: string, choice: ProviderChoice): Promise<Done> {
    return this.alone(() => this.setProviderNow(name, choice));
  }

  private async setProviderNow(name: string, choice: ProviderChoice): Promise<Done> {
    const at = await this.folderOf(name);
    if (!at || at.command) return no("There is no account of that name.");
    const url = providerUrl(choice.url);
    if (!url) return no("The address starts with https:// and has no key in it.");
    const model = choice.model.trim();
    const fast = choice.fast?.trim() || model;
    if (![model, fast].every((each) => /^[\w.:/[\]-]{1,200}$/.test(each)))
      return no("Write the model as the provider names it.");
    const file = join(at.dir, "settings.json");
    // Followed, a key could land in a folder that is shared or versioned.
    if ((await lstat(file).catch(() => undefined))?.isSymbolicLink())
      return no("Its settings.json is a link. Use an account with a file of its own.");
    const settings = await readSettings(file).catch(() => undefined);
    if (!settings) return no("Its settings.json cannot be read.");
    const { apiKeyHelper: _helper, ...other } = settings;
    const before = record(settings.env);
    // Another address never gets what was given for the one before.
    const same = text(before[VARS.url]) === url;
    const env = same
      ? before
      : Object.fromEntries(Object.entries(before).filter(([name]) => !LOGIN_ENV.test(name)));
    const kept = same ? (text(before[VARS.key]) ?? text(before[API_KEY])) : undefined;
    const key = choice.key?.trim() || kept;
    if (!key) return no("The key is missing.");
    if (/[\s\p{C}]/u.test(key)) return no("The key has a space or a line break in it.");
    await writePrivateFile(
      file,
      `${JSON.stringify(
        {
          ...other,
          env: {
            ...env,
            // Empty, so that one of this computer's environment does not go along.
            [API_KEY]: "",
            [VARS.url]: url,
            [VARS.key]: key,
            [VARS.model]: model,
            [VARS.opus]: model,
            [VARS.sonnet]: model,
            [VARS.haiku]: fast,
          },
        },
        null,
        2,
      )}\n`,
    );
    this.status.delete(at.dir);
    return { ok: true, name };
  }

  /** Makes an account with another provider's key; one that cannot be kept leaves no folder. */
  async addProvider(typed: string, choice: ProviderChoice): Promise<Done> {
    const made = await this.add(typed);
    if (!made.ok || !made.name) return made;
    const at = await this.folderOf(made.name);
    const set = await this.setProvider(made.name, choice).catch((error: Error) =>
      no(error.message),
    );
    if (set.ok || !at) return set;
    await this.remove(made.name);
    await rm(at.dir, { recursive: true, force: true });
    return set;
  }

  /**
   * Asks its models one short question, with no tools and in an empty folder. The
   * provider may charge for it, so it is only done when asked for.
   */
  async test(name: string): Promise<Done> {
    const at = await this.folderOf(name);
    const bin = this.bin();
    if (!at) return no("There is no account of that name.");
    if (!bin) return no("Claude Code is not installed.");
    if (at.command) return this.testCommand(name, at.command, bin);
    const settings = await this.settingsOf(at.dir).catch(() => undefined);
    if (!settings) return no("Its settings.json cannot be read.");
    const { url, keys, model, haiku, mark } = settings;
    const models = url ? [...new Set([model, haiku])] : ["haiku"];
    const empty = await mkdtemp(join(tmpdir(), "devpit-account-"));
    let why: string | undefined;
    try {
      for (const each of models) {
        why = await this.asked(bin, this.envOf(at.dir, at.isDefault), empty, each, keys);
        if (why === undefined) continue;
        if (each && url) why = `${each}: ${why}`;
        break;
      }
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
    this.status.delete(at.dir);
    return this.tested(name, at.dir, mark, why);
  }

  private async tested(name: string, key: string, mark: string, why?: string): Promise<Done> {
    const tests = await this.readTests();
    tests[key] = { at: Date.now(), mark, ok: why === undefined, ...(why ? { why } : {}) };
    await writePrivateFile(this.tests, `${JSON.stringify(tests)}\n`);
    return why === undefined ? { ok: true, name } : no(why);
  }

  /** First that the command still opens what it did, which costs nothing; then one question. */
  private async testCommand(name: string, command: CommandAccount, bin: string): Promise<Done> {
    const { home } = this.ctx.paths;
    const found = await probeCommand(home, this.ctx.env, command);
    let why = found.ok ? undefined : troubleOf(found);
    if (found.ok && found.dir !== resolve(command.dir))
      why = "The command uses another folder now. Save it again in Change the command.";
    if (why === undefined) {
      const program = putCommand(home, this.ctx.env, name, command, bin);
      if (program) this.status.delete(program);
      const empty = await mkdtemp(join(tmpdir(), "devpit-account-"));
      try {
        const env = this.envOf(resolve(command.dir), false, program);
        why = await checkProgram(env).then(
          () => this.asked(program ?? bin, env, empty, undefined, undefined),
          (error: Error) => error.message,
        );
      } finally {
        await rm(empty, { recursive: true, force: true });
      }
    }
    return this.tested(name, testOf(name), markOf(command), why);
  }

  /** Undefined when it answered; otherwise what it said. */
  private async asked(
    bin: string,
    env: Env,
    cwd: string,
    model: string | undefined,
    /** Undefined when the node does not know them: then all that looks like one is taken out. */
    keys: string[] | undefined,
  ): Promise<string | undefined> {
    const said = await exec(
      [
        ...[bin, "-p", "Reply with the word OK.", "--output-format", "json", "--tools", ""],
        ...["--strict-mcp-config", "--no-session-persistence", "--setting-sources", "user"],
        ...["--settings", '{"disableAllHooks":true}', ...(model ? ["--model", model] : [])],
      ],
      { env, cwd, timeoutMs: TEST_MS },
    ).catch(() => undefined);
    if (!said || said.timedOut) return "It did not answer in time.";
    const answer = answerOf(said.stdout);
    if (said.code === 0 && answer.is_error === false) return undefined;
    const errors = Array.isArray(answer.errors) ? answer.errors.filter(text).join(" ") : "";
    // The provider may repeat what it was given: taken out whole, before anything is cut.
    const told = text(answer.result) || errors || said.stderr.trim();
    const why = keys
      ? keys.flatMap(partsOf).reduce((left, key) => left.replaceAll(key, "***"), told)
      : told.replaceAll(/[\w.+/=~-]{16,}/g, "***");
    const silent = said.stdout.trim() ? "said something else" : "said nothing";
    return (
      why.replaceAll(/\s+/g, " ").slice(0, 300) || `Claude Code ${silent} (code ${said.code}).`
    );
  }

  private async readTests(): Promise<Record<string, Tested>> {
    return record(await readJson(this.tests).catch(() => undefined)) as Record<string, Tested>;
  }

  /** The login under way, if any. */
  loginNow(): Login | undefined {
    return this.login && { name: this.login.name, state: this.login.state };
  }

  /** Starts Claude Code's own login, which opens the browser; nothing of it passes here. */
  async startLogin(name: string): Promise<Done> {
    const at = await this.folderOf(name);
    const bin = this.bin();
    if (!at) return no("There is no account of that name.");
    if (!bin) return no("Claude Code is not installed.");
    this.cancelLogin();
    if (at.command) return no("Log in with the command itself, in a terminal.");
    const env = this.envOf(at.dir, at.isDefault);
    const ran = Bun.spawn(runnable([bin, "auth", "login"], env), {
      env,
      cwd: this.home,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const mine: NonNullable<typeof this.login> = {
      name,
      state: "waiting",
      stop: () => ran.kill(),
    };
    this.login = mine;
    const late = setTimeout(() => ran.kill(), LOGIN_MS);
    void ran.exited.then(async () => {
      clearTimeout(late);
      this.status.delete(at.dir);
      const loggedIn = await this.loggedIn(at.dir, at.isDefault);
      mine.state = loggedIn ? "done" : "failed";
    });
    return { ok: true, name };
  }

  cancelLogin(): void {
    this.login?.stop();
    this.login = undefined;
  }

  /** Agents that chose it by the old name do not find it any more: the page says so first. */
  rename(name: string, typed: string): Promise<Done> {
    return this.alone(() => this.renameNow(name, typed));
  }

  private async renameNow(name: string, typed: string): Promise<Done> {
    const at = await this.folderOf(name);
    if (!at) return no("There is no account of that name.");
    const next = accountName(typed);
    if (next === name) return { ok: true, name };
    const wrong = await this.nameProblem(next);
    if (wrong && next.toLowerCase() !== name.toLowerCase()) return no(wrong);
    if (!isProfileName(next)) return no(wrong ?? "That is not a name.");
    const { named } = await this.folders();
    // In its place: the order is the one the person sees.
    const kept = Object.entries(named).map(([each, dir]) => [each === name ? next : each, dir]);
    if (at.command) {
      const { dir: _, ...command } = at.command;
      const { claudeCommands } = await this.commandsWith(name, undefined);
      putCommand(this.ctx.paths.home, this.ctx.env, next, at.command, this.bin());
      await this.keep(Object.fromEntries(kept), {
        claudeCommands: { ...claudeCommands, [next]: command },
        ...(at.isDefault ? { claudeDefault: next } : {}),
      });
      const { [testOf(name)]: test, ...tests } = await this.readTests();
      if (test)
        await writePrivateFile(
          this.tests,
          `${JSON.stringify({ ...tests, [testOf(next)]: test })}\n`,
        );
      return { ok: true, name: next };
    }
    await this.keep(Object.fromEntries(name === "" ? [...kept, [next, at.dir]] : kept));
    return { ok: true, name: next };
  }

  /** Forgets an account; its folder, with its login and conversations, stays. */
  remove(name: string): Promise<Done> {
    return this.alone(() => this.removeNow(name));
  }

  private async removeNow(name: string): Promise<Done> {
    const { named, isDefault } = await this.folders();
    const { [name]: dir, ...left } = named;
    if (dir === undefined) return no("There is no account of that name.");
    if (isDefault(name, dir)) return no("Choose another default account first.");
    if (this.login?.name === name) this.cancelLogin();
    await this.keep(left, await this.commandsWith(name, undefined));
    return { ok: true, note: "A session that runs with it goes on until it ends." };
  }

  /** Has agents that choose no account use this one. The one before stays, under a name. */
  setDefault(name: string): Promise<Done> {
    return this.alone(() => this.setDefaultNow(name));
  }

  private async setDefaultNow(name: string): Promise<Done> {
    const { named, commands, standard, isDefault } = await this.folders();
    const dir = Object.hasOwn(named, name) ? named[name] : undefined;
    if (!dir) return no("There is no account of that name.");
    const all = { ...named };
    if (!Object.entries(all).some(([each, at]) => isDefault(each, at))) {
      all[this.usualName(standard, all)] = standard;
    }
    await this.keep(all, {
      claudeConfigDir: resolve(dir),
      claudeDefault: Object.hasOwn(commands, name) ? name : undefined,
    });
    return { ok: true, name, note: "It applies when the node starts again." };
  }

  /** What an account that was never named is called: as its folder is. */
  private usualName(folder: string, taken: Record<string, string>): string {
    const base = basename(folder).replace(/^\.?claude[-_.]?/, "") || "claude";
    const usual = isProfileName(accountName(base)) ? accountName(base) : "claude";
    let free = usual;
    for (let i = 2; Object.hasOwn(taken, free); i++) free = `${usual}-${i}`;
    return free;
  }

  /** Whether a folder is one of Claude Code's, to say so before it is used. */
  isFolder(path: string): boolean {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  }
}
