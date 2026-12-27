import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  alone,
  changeConfig,
  claudeConfigDir,
  exec,
  isProfileName,
  LOGIN_ENV,
  loadConfig,
  MAX_PROFILES,
  ownProfile,
  parseStatus,
  profileEnv,
  readJson,
  writePrivateFile,
} from "@devpit/node-core";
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
  state: AccountState;
  /** Why it cannot be used, or what its last test said. */
  why?: string;
  testedAt?: number;
  /** Another provider than Anthropic: its address and models, and whether a key is kept. */
  provider?: { url: string; model?: string; fast?: string; key: boolean };
};

export type Done = { ok: true; name?: string; note?: string } | { ok: false; reason: string };
const no = (reason: string): Done => ({ ok: false, reason });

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

const STATUS_MS = 60_000;
const LOGIN_MS = 10 * 60_000;
const TEST_MS = 60_000;

type Env = Record<string, string | undefined>;
type Tested = { at: number; mark: string; ok: boolean; why?: string };

/** What was typed, as the name an account goes by: the web takes letters, digits, dots and dashes. */
export const accountName = (typed: string): string =>
  typed.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, "-");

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

/**
 * The Claude Code accounts of this computer: each a config folder of its own, with a
 * login the CLI made or another provider's key. Only this computer makes, changes or
 * removes one; the cloud is told their names and whether they work.
 */
export class Accounts {
  private readonly status = new Map<
    string,
    { at: number; loggedIn: Promise<boolean | undefined> }
  >();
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

  private async folders(): Promise<{ named: Record<string, string>; standard: string }> {
    const named = (await loadConfig(this.ctx.paths.config)).claudeProfiles ?? {};
    return { named, standard: await this.standard() };
  }

  async list(): Promise<Account[]> {
    const { named, standard } = await this.folders();
    const rows = Object.entries(named).map(([name, dir]) => ({ name, dir: resolve(dir) }));
    if (!rows.some(({ dir }) => dir === standard)) rows.unshift({ name: "", dir: standard });
    const tests = await this.readTests();
    return Promise.all(
      rows.map(({ name, dir }) => this.look(name, dir, dir === standard, tests[dir])),
    );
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

  private envOf(folder: string, isDefault: boolean): Env {
    return isDefault && folder === claudeConfigDir(this.ctx.env)
      ? this.ctx.env
      : profileEnv(this.ctx.env, folder);
  }

  /** As the CLI's own status command says (ADR-0004), asked once a minute. */
  private loggedIn(folder: string, isDefault: boolean): Promise<boolean | undefined> {
    const last = this.status.get(folder);
    if (last && Date.now() - last.at < STATUS_MS) return last.loggedIn;
    const bin = this.bin();
    if (!bin) return Promise.resolve(undefined);
    const loggedIn = exec([bin, "auth", "status", "--json"], {
      env: this.envOf(folder, isDefault),
      timeoutMs: 15_000,
    }).then(
      ({ stdout }) => parseStatus(stdout).loggedIn,
      () => undefined,
    );
    this.status.set(folder, { at: Date.now(), loggedIn });
    return loggedIn;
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
    const given = folder?.trim().replace(/^~(?=\/|$)/, this.home);
    if (given !== undefined && !isAbsolute(given)) return no("Choose the folder's whole path.");
    const dir = resolve(given ?? join(this.home, `.claude-${name.toLowerCase()}`));
    if (Object.values(named).some((each) => resolve(each) === dir))
      return no("That folder is an account already.");
    if (given === undefined) {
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

  private keep(claudeProfiles: Record<string, string>, more: { claudeConfigDir?: string } = {}) {
    return changeConfig(this.ctx.paths.config, { claudeProfiles, ...more });
  }

  private async folderOf(name: string): Promise<{ dir: string; isDefault: boolean } | undefined> {
    const { named, standard } = await this.folders();
    const dir = name === "" ? standard : Object.hasOwn(named, name) ? named[name] : undefined;
    return dir ? { dir: resolve(dir), isDefault: resolve(dir) === standard } : undefined;
  }

  /** Has an account ask another provider, with a key that stays in its folder. */
  setProvider(name: string, choice: ProviderChoice): Promise<Done> {
    return this.alone(() => this.setProviderNow(name, choice));
  }

  private async setProviderNow(name: string, choice: ProviderChoice): Promise<Done> {
    const at = await this.folderOf(name);
    if (!at) return no("There is no account of that name.");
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
    const tests = await this.readTests();
    tests[at.dir] = { at: Date.now(), mark, ok: why === undefined, ...(why ? { why } : {}) };
    await writePrivateFile(this.tests, `${JSON.stringify(tests)}\n`);
    this.status.delete(at.dir);
    return why === undefined ? { ok: true, name } : no(why);
  }

  /** Undefined when it answered; otherwise what it said. */
  private async asked(
    bin: string,
    env: Env,
    cwd: string,
    model: string | undefined,
    keys: string[],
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
    let answer: Record<string, unknown> = {};
    try {
      answer = record(JSON.parse(said.stdout));
    } catch {
      // It failed before it could answer in its format.
    }
    if (said.code === 0 && answer.is_error === false) return undefined;
    // The provider may repeat what it was given: taken out whole, before anything is cut.
    const why = keys.reduce(
      (left, key) => left.replaceAll(key, "***"),
      text(answer.result) ?? said.stderr.trim(),
    );
    return why.replaceAll(/\s+/g, " ").slice(0, 300) || "It did not answer.";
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
    const ran = Bun.spawn([bin, "auth", "login"], {
      env: this.envOf(at.dir, at.isDefault),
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
    await this.keep(Object.fromEntries(name === "" ? [...kept, [next, at.dir]] : kept));
    return { ok: true, name: next };
  }

  /** Forgets an account; its folder, with its login and conversations, stays. */
  remove(name: string): Promise<Done> {
    return this.alone(() => this.removeNow(name));
  }

  private async removeNow(name: string): Promise<Done> {
    const { named, standard } = await this.folders();
    const { [name]: dir, ...left } = named;
    if (dir === undefined) return no("There is no account of that name.");
    if (resolve(dir) === standard) return no("Choose another default account first.");
    if (this.login?.name === name) this.cancelLogin();
    await this.keep(left);
    return { ok: true, note: "A session that runs with it goes on until it ends." };
  }

  /** Has agents that choose no account use this one. The one before stays, under a name. */
  setDefault(name: string): Promise<Done> {
    return this.alone(() => this.setDefaultNow(name));
  }

  private async setDefaultNow(name: string): Promise<Done> {
    const { named, standard } = await this.folders();
    const dir = Object.hasOwn(named, name) ? named[name] : undefined;
    if (!dir) return no("There is no account of that name.");
    const all = { ...named };
    if (
      resolve(dir) !== standard &&
      !Object.values(all).some((each) => resolve(each) === standard)
    ) {
      const base = basename(standard).replace(/^\.?claude[-_.]?/, "") || "claude";
      const usual = isProfileName(accountName(base)) ? accountName(base) : "claude";
      let free = usual;
      for (let i = 2; Object.hasOwn(all, free); i++) free = `${usual}-${i}`;
      all[free] = standard;
    }
    await this.keep(all, { claudeConfigDir: resolve(dir) });
    return { ok: true, name, note: "It applies when the node starts again." };
  }

  /** Whether a folder is one of Claude Code's, to say so before it is used. */
  isFolder(path: string): boolean {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  }
}
