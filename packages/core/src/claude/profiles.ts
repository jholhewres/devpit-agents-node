import { dirname, join } from "node:path";
import { type CliProfile, cliProfileName, DEFAULT_PROFILE } from "@devpit/protocol";
import { commandAccounts, loadConfig } from "../config.ts";
import { parseStatus } from "../detect.ts";
import { type EngineLogin as ClaudeLogin, ProfileUnavailable } from "../engine.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { ownProfile } from "../files.ts";
import { type Logger, silentLogger } from "../logger.ts";
import { ACCOUNT_VAR, checkProgram, fileTrouble, programIn, putCommand } from "./commands.ts";
import { claudeConfigDir, underConfigDir } from "./config-dir.ts";
import { CliServers } from "./servers.ts";

export type { EngineLogin as ClaudeLogin } from "../engine.ts";

type Env = Record<string, string | undefined>;

/** How long a login that was looked at counts. */
const LOGIN_MS = 60_000;

/** As many as `settings.state` carries. */
export const MAX_PROFILES = 16;

/**
 * Variables that pick an account, an address or a provider. Claude Code takes them
 * over a profile's own login, so a named one runs without the node's: of `ANTHROPIC_*`
 * only those that name a model are kept, so one not known here does not get through.
 */
export const LOGIN_ENV =
  /^(ANTHROPIC_(?!\w*MODEL)|CLAUDE_SECURESTORAGE_|CLAUDE_CODE_(OAUTH|USE|API|SKIP|HOST|PROVIDER)_|CLAUDE_\w*(AUTH|CRED|TOKEN(?!S)))/;

export const isProfileName = (name: string): boolean =>
  name !== DEFAULT_PROFILE && cliProfileName.safeParse(name).success;

/**
 * `env` with Claude Code run as the profile in `dir`, with no login but that profile's.
 * `program` is what opens it, when that is a command of the person's.
 */
export function profileEnv(env: Env, dir: string, program?: string): Env {
  const kept = Object.entries(env).filter(
    ([name]) => !LOGIN_ENV.test(name) && name !== ACCOUNT_VAR,
  );
  return {
    ...underConfigDir(Object.fromEntries(kept), dir),
    // With no login in `dir`, the CLI would take the account active in ~/.config/anthropic.
    ANTHROPIC_CONFIG_DIR: join(dir, "anthropic"),
    ...(program ? { [ACCOUNT_VAR]: program } : {}),
  };
}

/**
 * The Claude Code profiles the operator named on this computer: each a config
 * dir with its own login. The one the node itself runs with is `default`. Read
 * at each use, so a change holds from the next turn or session on.
 */
export class ClaudeProfiles {
  private readonly log: Logger;
  private readonly logins = new Map<string, { at: number; login: Promise<boolean | undefined> }>();
  private readonly servers = new Map<string, CliServers>();

  constructor(
    private readonly options: {
      /** The node's config file. */
      path: string;
      bin: () => string | undefined;
      env: Env;
      exec?: Exec;
      logger?: Logger;
      now?: () => number;
    },
  ) {
    this.log = options.logger ?? silentLogger;
  }

  /** What the web may offer: names and whether each is logged in, never a folder or an account. */
  async list(): Promise<CliProfile[]> {
    const found = await Promise.all(
      Object.entries(await this.named()).map(async ([name, { dir, program }]) => {
        if (!(await this.usable(name, dir))) return [];
        const env = profileEnv(this.options.env, dir, program);
        const loggedIn = await checkProgram(env).then(
          () => this.loggedIn(env),
          () => undefined,
        );
        return [{ cli: "claude" as const, name, ...(loggedIn === undefined ? {} : { loggedIn }) }];
      }),
    );
    return found.flat().slice(0, MAX_PROFILES);
  }

  /** The first of `names` that is here and logged in. Never another: it could be another account. */
  async choose(names: string[], { byCommand = true } = {}): Promise<ClaudeLogin> {
    const named = await this.named();
    const why: string[] = [];
    for (const name of names) {
      const own = name === DEFAULT_PROFILE;
      if (own && !byCommand && this.options.env[ACCOUNT_VAR]) {
        why.push(`${name} is opened by a command, which this cannot`);
        continue;
      }
      const { dir, program } = (!own && Object.hasOwn(named, name) && named[name]) || {};
      if (!own && !dir) why.push(`${name} is not on this computer`);
      else if (program && !byCommand) why.push(`${name} is opened by a command, which this cannot`);
      else if (dir && !(await this.usable(name, dir))) why.push(`${name} cannot be used`);
      else {
        const env = dir ? profileEnv(this.options.env, dir, program) : this.options.env;
        const wrong = await checkProgram(env).then(
          () => undefined,
          (error: Error) => error.message,
        );
        if (wrong) {
          why.push(`${name}: ${wrong}`);
          continue;
        }
        // Unknown is not refused: the CLI then says what is wrong itself.
        if ((await this.loggedIn(env)) === false) why.push(`${name} is not logged in`);
        else {
          const cliServers = dir && this.serversOf(dir, program);
          return {
            profile: name,
            configDir: claudeConfigDir(env),
            env,
            ...(cliServers ? { cliServers } : {}),
          };
        }
      }
    }
    throw new ProfileUnavailable(`No Claude Code profile can run this: ${why.join("; ")}.`);
  }

  /** Each by its name: its folder, and what opens it when that is a command. */
  private async named(): Promise<Record<string, { dir: string; program?: string }>> {
    const config = await loadConfig(this.options.path);
    const byCommand = commandAccounts(config);
    const home = dirname(this.options.path);
    const each = Object.entries(config.claudeProfiles ?? {}).map(
      async ([name, dir]): Promise<[string, { dir: string; program?: string }][]> => {
        const command = Object.hasOwn(byCommand, name) ? byCommand[name] : undefined;
        if (!command) return [[name, { dir }]];
        const trouble = await fileTrouble(home, this.options.env, command);
        if (trouble) {
          this.log.warn("an account's command is a file others may change: not used", {
            profile: name,
            by: trouble,
          });
          return [];
        }
        const program = putCommand(home, this.options.env, name, command, this.options.bin());
        // Never opened by its folder alone: that would be another account.
        return program ? [[name, { dir, program }]] : [];
      },
    );
    return Object.fromEntries((await Promise.all(each)).flat());
  }

  /** Has what opens the accounts of commands in place, the default one's among them. */
  async prepare(): Promise<void> {
    await this.named();
  }

  /** Claude Code runs the hooks a profile names: one another account could change is not used. */
  private async usable(name: string, dir: string): Promise<boolean> {
    try {
      if (await ownProfile(dir)) return true;
      this.log.warn("a Claude Code profile's folder is missing", { profile: name });
    } catch (error) {
      this.log.warn("a Claude Code profile is not used", {
        profile: name,
        why: (error as Error).message,
      });
    }
    return false;
  }

  /** As its own status command says (ADR-0004); undefined when it does not say. */
  private loggedIn(env: Env): Promise<boolean | undefined> {
    const now = (this.options.now ?? Date.now)();
    // The node's own login may come from its environment, so it never answers for a folder.
    const key =
      env === this.options.env ? "" : `${env[ACCOUNT_VAR] ?? ""}\n${claudeConfigDir(env)}`;
    const last = this.logins.get(key);
    if (last && now - last.at < LOGIN_MS) return last.login;
    const bin = this.options.bin();
    if (!bin) return Promise.resolve(undefined);
    const login = (this.options.exec ?? defaultExec)(
      [programIn(env, bin), "auth", "status", "--json"],
      {
        env,
        timeoutMs: 15_000,
      },
    ).then(
      ({ stdout }) => parseStatus(stdout).loggedIn,
      () => undefined,
    );
    this.logins.set(key, { at: now, login });
    return login;
  }

  private serversOf(dir: string, program?: string): CliServers {
    const key = `${program ?? ""}\n${dir}`;
    const known = this.servers.get(key);
    if (known) return known;
    const { bin, logger, exec } = this.options;
    const made = new CliServers({
      bin,
      env: profileEnv(this.options.env, dir, program),
      ...(logger ? { logger } : {}),
      ...(exec ? { exec } : {}),
    });
    this.servers.set(key, made);
    return made;
  }
}

/** The login for what the cloud asked, or the node's own when it named no profile. */
export async function loginFor(
  names: string[] | undefined,
  node: {
    profiles?: Pick<ClaudeProfiles, "choose"> | undefined;
    /** Whether an account a command opens will do. */
    byCommand?: boolean;
    env?: Env | undefined;
    cliServers?: NonNullable<ClaudeLogin["cliServers"]> | undefined;
  },
): Promise<ClaudeLogin> {
  const own = node.cliServers ? { cliServers: node.cliServers } : {};
  if (names?.length) {
    if (!node.profiles) throw new ProfileUnavailable("This node has no Claude Code profiles.");
    return {
      ...own,
      ...(await node.profiles.choose(names, { byCommand: node.byCommand ?? true })),
    };
  }
  const env = node.env ?? process.env;
  await checkProgram(env);
  return { configDir: claudeConfigDir(env), env, ...own };
}
