import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  commandLine,
  Diagnosis,
  type DiskUse,
  detect,
  exec,
  gitBash,
  heldByApp,
  httpOrigin,
  launcherOfClaude,
  McpCommands,
  type PairFailure,
  type ReachOptions,
  refusedClaude,
  SecretStore,
  SettingsStore,
  startAtLogin,
  startsAtLogin,
} from "@devpit/node-core";
import { DATA_PLACES } from "@devpit/protocol";
import { Accounts, type Done } from "../accounts.ts";
import { ActionDesk } from "../actions.ts";
import { ours, updateSeen } from "../auto-update.ts";
import { commandOf } from "../command-words.ts";
import { checksOf } from "../commands/doctor.ts";
import { managerOf, serviceState, setAutostart } from "../commands/service.ts";
import { diskOf, readStatus } from "../commands/status.ts";
import type { CommandContext } from "../context.ts";
import { EngineStore } from "../engines.ts";
import { inUse, isCompiled, layoutOf, selfCommand } from "../install.ts";
import { readLocalState } from "../local.ts";
import { changeSetting, opensLogins, readSettings } from "../local-settings.ts";
import { pairNode, unpairNode } from "../pairing.ts";
import { defaultName } from "../platform.ts";
import { APP_WINDOW, compareVersions, RELEASES, VERSION_PATTERN } from "../release.ts";
import { VERSION } from "../version.ts";
import figure from "./assets/figure.webp" with { type: "file" };
import inter from "./assets/inter.woff2" with { type: "file" };
import mark from "./assets/mark.png" with { type: "file" };
import { readLook, saveLook } from "./look.ts";
import pageText from "./page.html" with { type: "text" };
import { peerUid } from "./peer.ts";

const PAGE = pageText as unknown as string;
/** What the page is drawn with: the same for everyone, so it needs no token. */
const ASSETS: Record<string, [path: string, type: string]> = {
  "GET /inter.woff2": [inter, "font/woff2"],
  "GET /figure.webp": [figure, "image/webp"],
  "GET /mark.png": [mark, "image/png"],
};
/** Closed by itself when no page has asked for anything this long. */
const IDLE_MS = 15 * 60_000;
/** How long a browser has to open its link. */
export const OPEN_MS = 2 * 60_000;
/** The same reason to turn requests away is told at most this often. */
const REFUSAL_LOG_MS = 60_000;
/** How long what the system said of the service is taken as it was. */
const AUTOSTART_MS = 10_000;
/** How long what the node takes on the disk is shown as it was. */
const DISK_MS = 60_000;

/** The most a slow answer takes, in seconds: a test of an account, an update. */
const SLOW_S = 255;
const UPDATE_MS = 4 * 60_000;
/** An update that says nothing for this long is not going to end. */
const UPDATE_END_MS = 60 * 60_000;
/** What may take longer than the page's other requests. */
const SLOW = new Set([
  "GET /api/check",
  "POST /api/actions/keep",
  "POST /api/actions/service",
  "GET /api/accounts/logins",
  "GET /api/skills",
  "POST /api/accounts/look",
  "POST /api/accounts/command",
  "POST /api/accounts/test",
  "POST /api/engines/update",
  "POST /api/update",
  "POST /api/start",
]);

/** Compares in the same time whatever differs. */
function same(given: string, expected: Buffer): boolean {
  const bytes = Buffer.from(given);
  return bytes.length === expected.length && timingSafeEqual(bytes, expected);
}

/** A request no page of this node makes. */
class BadRequest extends Error {}

/** A text field of a request's body. */
function field(body: unknown, name: string): string | undefined {
  const value: unknown = body && typeof body === "object" ? Reflect.get(body, name) : undefined;
  if (value !== undefined && (typeof value !== "string" || value.length > 4096))
    throw new BadRequest();
  return value;
}

/** The same, which the request must have. */
function needed(body: unknown, name: string): string {
  const value = field(body, name);
  if (value === undefined) throw new BadRequest();
  return value;
}

/** `why` is the kind of `error` the page has words of its own for. */
type Pairing = {
  code?: string;
  uri?: string;
  expiresAt?: number;
  error?: string;
  why?: PairFailure;
};

/** This computer as devpit Agents names it. */
async function nameOf({ paths, config }: CommandContext): Promise<string> {
  const settings = new SettingsStore(paths.settings);
  await settings.load().catch(() => {});
  return settings.name ?? config.name ?? defaultName();
}

const MISSING_MS = 10_000;
/**
 * `at` is where it was found and not used, as other accounts can change it there;
 * `launcher`, what only starts it.
 */
type Missing = {
  what: "git" | "claude" | "login";
  at?: string | undefined;
  launcher?: string | undefined;
};

/** What agents cannot work without and this Windows does not have; asking Claude Code takes a moment. */
function missingHere(ctx: CommandContext): () => Missing[] {
  let found: Missing[] = [];
  let at = 0;
  const look = async () => {
    const named = ctx.config.claude;
    const { clis } = await detect({ env: ctx.env, ...(named ? { claudeBin: named } : {}) });
    const claude = clis.find((c) => c.name === "claude");
    const git = gitBash(ctx.env);
    const next: Missing[] = "missing" in git ? [{ what: "git", at: git.refused }] : [];
    if (!claude?.installed)
      next.push({
        what: "claude",
        at: refusedClaude(ctx.env),
        launcher: launcherOfClaude(ctx.env),
      });
    else if (!claude.loggedIn) next.push({ what: "login" });
    found = next;
  };
  return () => {
    if (process.platform === "win32" && Date.now() - at > MISSING_MS) {
      at = Date.now();
      void look().catch(() => {});
    }
    return found;
  };
}

/**
 * Opens Claude Code's own login in a window of its own, by the shortcut the
 * installer left: a program started from here would have no console to type in.
 */
function openLogin(ctx: CommandContext): boolean {
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  const shortcut = layout && join(layout.root, "Claude Code login.lnk");
  if (!shortcut || !existsSync(shortcut)) return false;
  const system = ctx.env.SystemRoot ?? ctx.env.SYSTEMROOT ?? "C:\\Windows";
  Bun.spawn([join(system, "explorer.exe"), shortcut], {
    stdio: ["ignore", "ignore", "ignore"],
  }).unref();
  return true;
}

/** What starts the node of this page again, and keeps it running where it can. */
const startCommand = ({ nodeEnv }: CommandContext) =>
  `devpit-node ${nodeEnv === "prod" ? "" : `--env ${nodeEnv} `}service install`;

export type Screen = {
  /** With the token after the `#`. */
  url: string;
  port: number;
  /** Resolves when it stops, by `stop` or for lack of use. */
  closed: Promise<void>;
  /** Starts pairing, as the page's button does. */
  pair(options?: { cloud?: string | undefined; name?: string | undefined }): void;
  /** A link that opens the page once, soon: for a browser's command line, which others can read. */
  openLink(): string;
  stop(): void;
};

export type ScreenOptions = {
  port?: number;
  idleMs?: number;
  /** Accounts besides this one and root whose programs may connect. */
  alsoUids?: number[];
  peer?: typeof peerUid;
  onCode?: (code: string, uri: string) => void;
  onPaired?: (nodeId: string) => void;
  /** Given by the desktop app, which starts the node itself. */
  onStart?: () => void;
  /** Its own version: the update of the node does not change its window. */
  app?: string;
  /** Told once, when another version of the node came into use after this page's. */
  onOutdated?: () => void;
  onPairError?: (message: string) => void;
  /** How a service is reached (tests). */
  reach?: ReachOptions;
  /** Told of each change made from the page and of requests turned away; never the token. */
  log?: (line: string) => void;
};

/**
 * The node's own page, on 127.0.0.1 only. Every answer that says or changes
 * anything needs the token of the link, new each time; a request must name
 * this computer as its host, so a website cannot reach it under a name of its
 * own; and on Linux the connection must come from this account, as the kernel
 * says, so another one on the computer gains nothing from seeing the link.
 */
export function startScreen(ctx: CommandContext, options: ScreenOptions = {}): Screen {
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  const peer = options.peer ?? peerUid;
  const uids = new Set([process.getuid?.() ?? 0, 0, ...(options.alsoUids ?? [])]);
  let state: Pairing | undefined;
  let attempt: AbortController | undefined;
  let once: { code: Buffer; until: number } | undefined;
  const missing = missingHere(ctx);
  const accounts = new Accounts(ctx);
  const engines = new EngineStore(ctx);
  const desk = new ActionDesk(ctx, options.reach);
  const held = () => heldByApp(ctx.paths).catch(() => undefined);
  /** How a stopped node is started: from this page, from the app, or by a command where there is neither. */
  const starting = async () => {
    const inApp = options.onStart !== undefined;
    if (inApp || (await held())) return { app: true, startable: inApp };
    return (await startsAlone()) === undefined ? { start: startCommand(ctx) } : { startable: true };
  };
  let updating: Promise<{ ok: boolean; note?: string; reason?: string }> | undefined;
  /** The version a person asked for that is being installed, and why the last one was not. */
  let installing: { to: string; from: string } | undefined;
  let notInstalled: string | undefined;
  let outdated = false;
  const layout = isCompiled() ? layoutOf(process.execPath) : undefined;
  /** The version in use, which may be another than this page's by now. */
  const version = async () => (layout && (await inUse(layout))) ?? VERSION;
  const updateNow = async () => {
    // Under way, the new one is not known to work.
    const current = installing?.from ?? (await version());
    // Not over a login or a pairing half way, which end with this page.
    const asked = state?.code !== undefined || accounts.loginNow()?.state === "waiting";
    if (current !== VERSION && !updating && !outdated && !asked) {
      outdated = true;
      options.onOutdated?.();
    }
    const seen = await updateSeen(ctx.paths, current);
    const window =
      options.app !== undefined && compareVersions(options.app, APP_WINDOW) < 0
        ? `${RELEASES}/latest/download/devpit-agents-linux-x64.deb`
        : undefined;
    return {
      version: current,
      update: {
        ...seen,
        ...(seen.version ? { news: `${RELEASES}/tag/v${seen.version}` } : {}),
        // A server's is root's to change.
        ...(seen.version && layout && !(await ours(layout)) ? { byRoot: true } : {}),
        ...(installing ? { installing: installing.to } : {}),
        ...(notInstalled && !seen.failed && !seen.done ? { error: notInstalled } : {}),
        ...(window ? { window } : {}),
      },
    };
  };
  const update = async (...args: string[]) => {
    const ran = await exec([...selfCommand(), "update", ...args], {
      env: ctx.env,
      timeoutMs: UPDATE_END_MS,
    });
    const said = `${ran.stdout}\n${ran.stderr}`.trim().split("\n").at(-1) ?? "";
    return ran.code === 0 ? { ok: true, note: said } : { ok: false, reason: said };
  };
  const diagnosis = new Diagnosis(ctx.paths.diagnosis);
  let lastSeen = Date.now();
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const startPairing: Screen["pair"] = ({ cloud, name } = {}) => {
    attempt?.abort();
    const mine = new AbortController();
    attempt = mine;
    state = {};
    const set = (next: Pairing | undefined) => {
      if (attempt === mine) state = next;
    };
    pairNode(ctx, {
      cloud,
      name,
      signal: mine.signal,
      onCode: (code) => {
        const uri = code.verificationUriComplete ?? code.verificationUri;
        set({ code: code.userCode, uri, expiresAt: Date.now() + code.expiresIn * 1000 });
        options.onCode?.(code.userCode, uri);
      },
    })
      .then((result) => {
        if (mine.signal.aborted) return;
        set(result.ok ? undefined : { error: result.message, why: result.reason });
        if (result.ok) options.onPaired?.(result.credentials.nodeId);
        else options.onPairError?.(result.message);
      })
      .catch((error: Error) => {
        set({ error: error.message });
        options.onPairError?.(error.message);
      });
  };

  // The page asks every two seconds, and only a change of it or of the system's makes this another.
  let autostart: { on: boolean | undefined; at: number } | undefined;
  const startsAlone = async () => {
    if (await held()) return process.platform === "linux" ? startsAtLogin(ctx.env) : undefined;
    if (!autostart || Date.now() - autostart.at > AUTOSTART_MS) {
      const service = await serviceState(ctx).catch(() => undefined);
      // A server's is root's to change, and on Windows it always does.
      autostart = {
        on:
          service?.scope === "user" && managerOf(ctx) !== "windows" ? service.autostart : undefined,
        at: Date.now(),
      };
    }
    return autostart.on;
  };

  let disk: { bytes?: DiskUse; at: number } | undefined;
  /** As last counted: the page never waits for a folder to be read. */
  const diskSeen = () => {
    if (!disk || Date.now() - disk.at > DISK_MS) {
      const counted: typeof disk = { ...disk, at: Date.now() };
      disk = counted;
      diskOf(ctx).then(
        (bytes) => {
          counted.bytes = bytes;
        },
        () => {},
      );
    }
    return disk.bytes;
  };

  /** Says in the log what was changed; never a key, nor a folder of an account. */
  const changing = async (what: string, change: Promise<Done>): Promise<Done> => {
    const done = await change;
    if (done.ok) options.log?.(`Changed from the page: ${what}`);
    return done;
  };
  const setAtLogin = async (value: string) => {
    if (process.platform !== "linux") return { ok: false, reason: "Not on this system." };
    startAtLogin(ctx.env, value === "allow");
    return { ok: true };
  };

  const actions: Record<string, (body: unknown) => Promise<unknown>> = {
    "GET /api/accounts": async () => ({
      accounts: await accounts.list(),
      found: await accounts.found(),
      commands: process.platform !== "win32",
      login: accounts.loginNow(),
      engines: await engines.list(),
    }),
    // For the page alone, which only this computer opens: whose login each one is.
    "GET /api/accounts/logins": () => accounts.logins(),
    "GET /api/skills": async () => ({ accounts: await accounts.skills() }),
    "POST /api/accounts/look": (body) =>
      accounts.lookFirst(needed(body, "name"), field(body, "folder")),
    "GET /api/engines/logins": () => engines.logins(),
    "POST /api/accounts/add": (body) =>
      changing("an account was added", accounts.add(needed(body, "name"), field(body, "folder"))),
    "POST /api/accounts/command": (body) => {
      const isNew = field(body, "is") === "new";
      return changing(
        isNew ? "an account was added" : "an account's command",
        accounts.setCommand(
          needed(body, "name"),
          needed(body, "command"),
          field(body, "args") ?? "",
          isNew,
          field(body, "agreed") === "yes",
        ),
      );
    },
    "POST /api/accounts/provider": (body) => {
      const [name, key, fast] = [needed(body, "name"), field(body, "key"), field(body, "fast")];
      const choice = {
        url: needed(body, "url"),
        model: needed(body, "model"),
        ...(key ? { key } : {}),
        ...(fast ? { fast } : {}),
      };
      return field(body, "is") === "new"
        ? changing("an account was added", accounts.addProvider(name, choice))
        : changing("an account's provider", accounts.setProvider(name, choice));
    },
    "POST /api/accounts/notes": (body) =>
      changing("an account's security notes were read", accounts.readNotes(needed(body, "name"))),
    "POST /api/accounts/login": (body) => accounts.startLogin(needed(body, "name")),
    "POST /api/accounts/login/cancel": async () => {
      accounts.cancelLogin();
      return { ok: true };
    },
    "POST /api/accounts/test": (body) => accounts.test(needed(body, "name")),
    "POST /api/accounts/rename": (body) =>
      changing("an account's name", accounts.rename(needed(body, "name"), needed(body, "to"))),
    "POST /api/accounts/remove": (body) =>
      changing("an account was removed", accounts.remove(needed(body, "name"))),
    "POST /api/accounts/default": (body) =>
      changing("the default account", accounts.setDefault(needed(body, "name"))),
    "POST /api/engines/key": (body) => {
      const key = needed(body, "key");
      return needed(body, "engine") === "codex"
        ? changing("the key of Codex", engines.setCodexKey(key))
        : changing("a key of OpenCode", engines.setOpenCodeKey(needed(body, "provider"), key));
    },
    "POST /api/engines/key/remove": (body) =>
      changing(
        "an engine's key was removed",
        engines.removeKey(needed(body, "engine"), field(body, "provider") ?? ""),
      ),
    "POST /api/engines/update": (body) => {
      const engine = needed(body, "engine");
      return changing(`${engine} was updated`, engines.update(engine));
    },
    "POST /api/actions/keep": async (body) => {
      const kept = await desk.keep(
        needed(body, "id"),
        needed(body, "origin"),
        needed(body, "value"),
        field(body, "sure") === "yes",
      );
      if (kept.ok) options.log?.("Changed from the page: a key an agent asked for was kept");
      return kept;
    },
    "POST /api/actions/service": async (body) => {
      const yes = (name: string) => field(body, name) === "yes";
      const kept = await desk.keepService(
        needed(body, "id"),
        needed(body, "value"),
        {
          host: needed(body, "host"),
          confirm: needed(body, "confirm"),
          header: field(body, "header") ?? "",
          days: needed(body, "days"),
          allWork: yes("allWork"),
          reads: yes("reads"),
          freeWrites: yes("freeWrites"),
        },
        yes("sure"),
        (what) => options.log?.(`Changed from the page: the key of a service was kept ${what}`),
      );
      return kept;
    },
    "POST /api/services/remove": (body) =>
      changing(
        "the key of a service was removed",
        desk.removeKey(needed(body, "id")) as Promise<Done>,
      ),
    "POST /api/actions/decline": (body) => desk.decline(needed(body, "id")),
    "POST /api/secrets": async (body) => {
      const [name, value] = [needed(body, "name").trim(), needed(body, "value")];
      const origin = field(body, "origin")?.trim();
      if (!value) return { ok: false, reason: "The value is missing." };
      const save = new SecretStore(ctx.paths.secrets).set(name, value, origin ? [origin] : []);
      return changing(
        "a secret",
        save.then(() => ({ ok: true })),
      );
    },
    "POST /api/secrets/remove": async (body) => {
      const gone = await new SecretStore(ctx.paths.secrets).remove(needed(body, "name"));
      return gone ? { ok: true } : { ok: false, reason: "There is no such secret." };
    },
    // Told back whole first: it is allowed only as it was read.
    "POST /api/mcp/command": async (body) => {
      const command = commandOf(needed(body, "line"));
      if (!command) return { ok: false, reason: "That is not a whole command." };
      const line = commandLine(command);
      if (field(body, "read") !== line) return { ok: true, line };
      const allow = new McpCommands(ctx.paths.mcpCommands).allow(command);
      return changing(
        "a program of MCP was allowed",
        allow.then(() => ({ ok: true })),
      );
    },
    "GET /api/check": async () => ({ ok: true, checks: await checksOf(ctx) }),
    "POST /api/diagnose": async (body) => {
      if (needed(body, "value") === "allow") await diagnosis.start(30);
      else await diagnosis.stop();
      return { ok: true };
    },
    "POST /api/update": async (body) => {
      const to = field(body, "version");
      if (to !== undefined) {
        if (!VERSION_PATTERN.test(to)) throw new BadRequest();
        if (updating) return { ok: false, reason: "Another update of this node is under way." };
        notInstalled = undefined;
        updating = version()
          .then((from) => {
            installing = { to, from };
            return update("--offered", to);
          })
          .catch((error: Error) => ({ ok: false, reason: error.message }))
          .then((ended) => {
            if (!ended.ok) notInstalled = ended.reason || "?";
            return ended;
          })
          .finally(() => {
            updating = installing = undefined;
          });
        return { ok: true };
      }
      updating ??= update().finally(() => {
        updating = undefined;
      });
      // Never ended half way: it may be putting the version before back.
      const late = Bun.sleep(UPDATE_MS).then(() => ({ ok: true, note: "The update goes on." }));
      return Promise.race([updating, late]);
    },
    "POST /api/start": async () => {
      if (options.onStart) options.onStart();
      else {
        const ran = await exec([...selfCommand(), "service", "start"], {
          env: ctx.env,
          timeoutMs: 60_000,
        });
        if (ran.code !== 0) return { ok: false, reason: ran.stderr.trim().slice(-300) };
      }
      return { ok: true };
    },
    "GET /api/state": async () => {
      const local = await readLocalState(ctx);
      const status = await readStatus(ctx);
      return {
        env: ctx.nodeEnv,
        ...(await updateNow()),
        name: await nameOf(ctx),
        // A file the node refuses is still a pairing to undo.
        paired: local.credentials !== undefined || local.credentialsError !== undefined,
        nodeId: local.credentials?.nodeId,
        accountId: local.credentials?.accountId,
        cloud: local.credentials?.cloud ?? local.credentialsError,
        running: status.report.running,
        connected: status.report.connected,
        // While it runs: what a stopped node wrote last may be of another pairing.
        ...(status.report.running ? { refused: status.state?.refusedReason } : {}),
        ...(await starting()),
        diagnosing: (await diagnosis.until().catch(() => undefined)) !== undefined,
        isolated: process.platform !== "win32",
        missing: missing(),
        sessions: status.report.sessions,
        asked: await desk.list(),
        serviceKeys: await desk.keys(),
        ...(status.report.idle === false ? { atWork: true } : {}),
        runtime: status.report.runtime,
        disk: diskSeen(),
        ...(state ? { pairing: state } : {}),
        settings: await readSettings(ctx),
        autostart: await startsAlone(),
        places: DATA_PLACES,
      };
    },
    "POST /api/settings": async (body) => {
      const [key, value] = [field(body, "key"), field(body, "value")];
      if (key === undefined || value === undefined) throw new BadRequest();
      // Asked first: the page says what it opens, and sends it again once the person is sure.
      const kept =
        key === "folders.add" && field(body, "sure") !== "yes" && opensLogins(ctx, value);
      if (kept) return { ok: false, reason: "This folder keeps keys or logins.", logins: kept };
      autostart = undefined;
      const changed = await (key === "autostart"
        ? (await held())
          ? setAtLogin(value)
          : setAutostart(ctx, value)
        : changeSetting(ctx, key, value));
      // An MCP address or command line may hold a key: of one only its origin is told, of the other nothing.
      const told = key.startsWith("mcp.origins.")
        ? ` ${httpOrigin(value) ?? ""}`
        : key.startsWith("mcp.commands.")
          ? ""
          : ` ${value}`;
      if (changed.ok) options.log?.(`Changed from the page: ${key}${told}`);
      return changed;
    },
    "POST /api/login": async () => {
      if (process.platform !== "win32") throw new BadRequest();
      return { ok: openLogin(ctx) };
    },
    "POST /api/look": async (body) => {
      if (!(await saveLook(ctx.paths.home, body))) throw new BadRequest();
      return { ok: true };
    },
    "POST /api/pair": async (body) => {
      const cloud = field(body, "cloud");
      // Where a production node pairs is never the page's to say.
      startPairing(ctx.nodeEnv === "dev" && cloud ? { cloud } : {});
      return { ok: true };
    },
    "POST /api/pair/cancel": async () => {
      attempt?.abort();
      state = undefined;
      return { ok: true };
    },
    "POST /api/unpair": async () => {
      attempt?.abort();
      state = undefined;
      const { ended, running, unsure } = await unpairNode(ctx);
      if (ended) options.log?.("Unpaired from the page.");
      return ended
        ? { ok: true, revoked: ended.revoked, running, unsure }
        : {
            ok: false,
            reason: `This node is not paired.${running ? " A node still runs with the pairing it had: stop it." : ""}`,
          };
    },
  };

  const told = new Map<string, number>();
  const tell = (why: string) => {
    const now = Date.now();
    if (now - (told.get(why) ?? 0) < REFUSAL_LOG_MS) return;
    told.set(why, now);
    options.log?.(`Turned a request away: ${why}.`);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    maxRequestBodySize: 16 * 1024,
    // Unpairing waits for the cloud, then for a running node to stop.
    idleTimeout: 60,
    // Never an error page with the node's paths in it.
    development: false,
    error: () => new Response("error", { status: 500 }),
    async fetch(req, srv) {
      const url = new URL(req.url);
      const nonce = randomBytes(16).toString("base64");
      const headers: Record<string, string> = {
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        "cross-origin-resource-policy": "same-origin",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      };
      const refuse = (status: number, why?: string) => {
        if (why) tell(why);
        return new Response(null, { status, headers });
      };
      const host = (req.headers.get("host") ?? "").replace(/:\d+$/, "");
      if (host !== "127.0.0.1" && host !== "localhost") return refuse(403, "it named another host");
      // All of 127.0.0.0/8 is this computer: from 127.0.0.2 another account may use
      // the very port the operator's browser has, and would be taken for it below.
      const client = srv.requestIP(req);
      if (client?.address !== "127.0.0.1") return refuse(403, "it came from another address");
      if (process.platform === "linux") {
        const uid = await peer(client.port, srv.port ?? 0);
        if (uid === undefined || !uids.has(uid))
          return refuse(403, `it came from another account (uid ${uid ?? "unknown"})`);
      }
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /") {
        const { lang, theme } = await readLook(ctx.paths.home, ctx.env);
        const page = PAGE.replaceAll("__NONCE__", nonce).replace(
          '<html lang="en" data-theme="dark">',
          `<html lang="${lang}" data-theme="${theme}">`,
        );
        return new Response(page, {
          headers: { ...headers, "content-type": "text/html; charset=utf-8" },
        });
      }
      const asset = Object.hasOwn(ASSETS, route) ? ASSETS[route] : undefined;
      if (asset)
        return new Response(Bun.file(asset[0]), {
          headers: { ...headers, "content-type": asset[1] },
        });
      if (route === "POST /api/open") {
        const body: unknown = await req.json().catch(() => undefined);
        // Read once the body is in, with nothing awaited until it is spent: two
        // requests that overlap never both find it.
        const link = once;
        const code: unknown = body && typeof body === "object" && Reflect.get(body, "code");
        if (!link || Date.now() > link.until || typeof code !== "string" || !same(code, link.code))
          return refuse(401, "its link was used already, or is old");
        once = undefined;
        lastSeen = Date.now();
        options.log?.("The page was opened with its one-use link.");
        return Response.json({ token }, { headers });
      }
      if (!same(req.headers.get("authorization") ?? "", expected))
        return refuse(401, "it did not have this page's token");
      lastSeen = Date.now();
      const action = Object.hasOwn(actions, route) ? actions[route] : undefined;
      if (!action) return refuse(404);
      if (SLOW.has(route)) srv.timeout(req, SLOW_S);
      try {
        const body = req.method === "POST" ? await req.json() : undefined;
        return Response.json(await action(body), { headers });
      } catch (error) {
        const bad = error instanceof BadRequest || error instanceof SyntaxError;
        return Response.json(
          { ok: false, reason: bad ? "Not a request this page makes." : (error as Error).message },
          { status: bad ? 400 : 200, headers },
        );
      }
    },
  });
  const idle = options.idleMs ?? IDLE_MS;
  const timer = setInterval(
    () => {
      if (Date.now() - lastSeen > idle) stop();
    },
    Math.min(idle, 5000),
  );
  function stop() {
    clearInterval(timer);
    attempt?.abort();
    accounts.cancelLogin();
    server.stop(true);
    resolveClosed();
  }
  const port = server.port ?? 0;
  const base = `http://127.0.0.1:${port}/`;
  const openLink = () => {
    const code = randomBytes(32).toString("base64url");
    once = { code: Buffer.from(code), until: Date.now() + OPEN_MS };
    return `${base}#open.${code}`;
  };
  return { url: `${base}#${token}`, port, closed, pair: startPairing, openLink, stop };
}
