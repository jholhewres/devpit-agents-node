import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AcpFound,
  CODEX_KEY,
  detect,
  exec,
  keepsCodexKey,
  LATE_REFUSED_CLAUDE,
  MIN_CODEX,
  OPENCODE,
  SecretStore,
} from "@devpit/node-core";
import type { Done } from "./accounts.ts";
import type { CommandContext } from "./context.ts";
import { openCodeOf } from "./opencode.ts";

/** What of an engine is missing for agents to run on it; none when they may. */
export type Missing = "program" | "version" | "isolation" | "key";
export type Engine = {
  version?: string;
  path?: string;
  missing: Missing[];
  /** The oldest version agents run on. */
  min: string;
};
export type Engines = {
  /** `late`: this version lets an action go when the node's check of it takes too long. */
  claude: { version?: string; path?: string; late?: boolean };
  codex: Engine & { checked: boolean };
  opencode: Engine & { providers: string[] };
};
/** Whether the person is logged in to each, as its own status command says; none when it does not. */
export type Logins = { codex?: boolean; opencode?: boolean };
export type Updatable = "claude" | "codex" | "opencode";

/** Each CLI's own way to update itself: the node never replaces one. */
const UPDATE: Record<Updatable, string[]> = {
  claude: ["update"],
  codex: ["update"],
  opencode: ["upgrade"],
};
/** Asks each whether there is a login: `opencode` in a server of its own, so that none stays. */
const LOGIN = {
  codex: ["login", "status"],
  opencode: ["auth", "list", "--standalone", "--format", "json"],
};
const LOGIN_MS = 30_000;
const UPDATE_MS = 4 * 60_000;
const FRESH_MS = 30_000;
const MODELS = "https://api.openai.com/v1/models";
const PROVIDER = /^[a-z0-9][a-z0-9-]{0,40}$/;

const no = (reason: string): Done => ({ ok: false, reason });
const wrongKey = (key: string) =>
  !key ? "The key is missing." : /[\s\p{C}]/u.test(key) || key.length > 4096 ? BAD_KEY : undefined;
const BAD_KEY = "The key has a space or a line break in it.";

/**
 * The programs agents run on in this computer, and the keys of those that need one.
 * A key goes from the page to this computer's secrets, and is never told back.
 */
export class EngineStore {
  private seen: { at: number; engines: Promise<Engines> } | undefined;
  /** `at` is when they answered: none while they are asked. */
  private told: { at?: number; logins: Promise<Logins> } | undefined;
  private readonly openCode;
  /** Whether OpenAI took the key that is kept, asked since this page started. */
  private checked = false;

  constructor(
    private readonly ctx: CommandContext,
    private readonly models = MODELS,
  ) {
    this.openCode = openCodeOf(ctx);
  }

  private get secrets(): SecretStore {
    return new SecretStore(this.ctx.paths.secrets);
  }

  list(): Promise<Engines> {
    if (this.seen && Date.now() - this.seen.at < FRESH_MS) return this.seen.engines;
    const engines = this.look();
    this.seen = { at: Date.now(), engines };
    engines.catch(() => {
      this.seen = undefined;
    });
    return engines;
  }

  private async look(): Promise<Engines> {
    const { env, paths, config } = this.ctx;
    const [{ clis }, key, names, own] = await Promise.all([
      detect({ env, codexKey: () => keepsCodexKey(paths), claudeBin: config.claude }),
      keepsCodexKey(paths),
      this.secrets.names().catch((): string[] => []),
      this.openCode.look().catch((): AcpFound | undefined => undefined),
    ]);
    const of = (name: string) => {
      const found = clis.find((cli) => cli.name === name && cli.installed);
      return found && { version: found.version, path: found.path };
    };
    const codex = of("codex");
    const old =
      codex !== undefined && (!codex.version || Bun.semver.order(codex.version, MIN_CODEX) < 0);
    const providers = names
      .filter(OPENCODE.isKey)
      .map((name) => name.slice("OPENCODE_".length, -"_KEY".length).toLowerCase())
      .map((name) => name.replaceAll("_", "-"));
    const isolated = own?.why === "unsealed" ? ["isolation" as const] : [];
    const claude = of("claude");
    // On Windows the check has a limit of its own, whatever the version.
    const late =
      process.platform !== "win32" &&
      claude?.version !== undefined &&
      Bun.semver.order(claude.version, LATE_REFUSED_CLAUDE) < 0;
    return plain({
      claude: { ...claude, ...(late && { late }) },
      codex: {
        ...codex,
        min: MIN_CODEX,
        checked: key && this.checked,
        missing: [
          ...(codex ? (old ? ["version" as const] : []) : ["program" as const]),
          ...(key ? [] : ["key" as const]),
        ],
      },
      opencode: {
        ...(own && { version: own.version, path: own.path }),
        min: OPENCODE.min,
        providers,
        missing: [
          ...(own ? (own.why === "old" ? ["version" as const] : isolated) : ["program" as const]),
          ...(providers.length ? [] : ["key" as const]),
        ],
      },
    });
  }

  /** Apart from `list`: OpenCode takes seconds to say it. */
  logins(): Promise<Logins> {
    const { told } = this;
    if (told && (told.at === undefined || Date.now() - told.at < FRESH_MS)) return told.logins;
    const asked: typeof this.told = { logins: this.askLogins() };
    this.told = asked;
    asked.logins.then(
      () => {
        asked.at = Date.now();
      },
      () => {
        this.told = undefined;
      },
    );
    return asked.logins;
  }

  private async askLogins(): Promise<Logins> {
    const { codex, opencode } = await this.list();
    // An empty folder: a CLI loads what the project it runs in brings.
    const empty = await mkdtemp(join(tmpdir(), "devpit-login-"));
    try {
      const [inCodex, inOpenCode] = await Promise.all([
        this.login("codex", codex.path, empty),
        this.login("opencode", opencode.path, empty),
      ]);
      return plain({ codex: inCodex, opencode: inOpenCode });
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  }

  /** Yes, no or not known: whatever else the program says of it is dropped here (ADR-0004). */
  private async login(
    which: keyof typeof LOGIN,
    path: string | undefined,
    cwd: string,
  ): Promise<boolean | undefined> {
    if (!path) return undefined;
    const ran = await exec([path, ...LOGIN[which]], {
      env: this.ctx.env,
      cwd,
      timeoutMs: LOGIN_MS,
    }).catch(() => undefined);
    if (!ran || ran.timedOut) return undefined;
    // It ends with 1 for a broken config too.
    if (which === "codex")
      return (
        ran.code === 0 || (/^Not logged in/m.test(ran.stdout + ran.stderr) ? false : undefined)
      );
    try {
      const all = JSON.parse(ran.stdout) as { connections?: { type?: string }[] }[];
      // A key in the environment is no login.
      return all.some(({ connections }) => connections?.some(({ type }) => type !== "env"));
    } catch {
      return undefined;
    }
  }

  /** Keeps the person's OpenAI key; one that OpenAI refuses is not kept. */
  async setCodexKey(typed: string): Promise<Done> {
    const key = typed.trim();
    const wrong = wrongKey(key);
    if (wrong) return no(wrong);
    // Only lists the models: it is asked without a charge.
    const answer = await fetch(this.models, {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    }).then(
      async (said) => {
        await said.body?.cancel();
        return said.status;
      },
      () => undefined,
    );
    if (answer === 401) return no("OpenAI does not take this key.");
    await this.secrets.set(CODEX_KEY, key);
    this.checked = answer === 200;
    this.seen = undefined;
    return this.checked
      ? { ok: true }
      : { ok: true, note: "Saved, but OpenAI did not say whether the key works." };
  }

  async setOpenCodeKey(provider: string, typed: string): Promise<Done> {
    const name = provider.trim().toLowerCase();
    if (!PROVIDER.test(name)) return no("Write the provider as OpenCode names it.");
    const key = typed.trim();
    const wrong = wrongKey(key);
    if (wrong) return no(wrong);
    await this.secrets.set(OPENCODE.keyOf(name), key);
    this.seen = undefined;
    return { ok: true };
  }

  /** Forgets a key; agents on that engine stop until there is another. */
  async removeKey(engine: string, provider: string): Promise<Done> {
    const name = engine === "codex" ? CODEX_KEY : OPENCODE.keyOf(provider);
    if (engine !== "codex" && !OPENCODE.isKey(name)) return no("There is no such key.");
    this.seen = undefined;
    return (await this.secrets.remove(name)) ? { ok: true } : no("There is no such key.");
  }

  /** Has a CLI update itself, as its own command does in a terminal. */
  async update(which: string): Promise<Done> {
    const args = Object.hasOwn(UPDATE, which) ? UPDATE[which as Updatable] : undefined;
    if (!args) return no("There is no such program.");
    const before = (await this.list())[which as Updatable];
    if (!before.path) return no("It is not installed.");
    const ran = await exec([before.path, ...args], {
      env: this.ctx.env,
      timeoutMs: UPDATE_MS,
    }).catch(() => undefined);
    this.seen = undefined;
    if (!ran || ran.timedOut) return no("The update did not end in time.");
    if (ran.code !== 0) {
      const why = (ran.stderr.trim() || ran.stdout.trim()).split("\n").slice(-3).join(" ");
      return no(`The update did not work: ${Bun.stripANSI(why).slice(0, 300)}`);
    }
    const { version } = (await this.list())[which as Updatable];
    return version === before.version
      ? { ok: true, note: "It is still the same version." }
      : { ok: true };
  }
}

/** With no key whose value is undefined, as the page reads it. */
const plain = <T>(engines: T): T => JSON.parse(JSON.stringify(engines));
