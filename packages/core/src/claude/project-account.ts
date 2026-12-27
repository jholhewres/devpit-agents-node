import { createHash, randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { tryCanonical } from "../canonical.ts";
import { shellQuote } from "../exec.ts";
import { readJson, writePrivateFile } from "../files.ts";
import { stripControl } from "../sessions/text.ts";
import { windows } from "../windows/path.ts";

type Env = Record<string, string | undefined>;

/** Where Claude Code's requests go, and through what. */
export const ADDRESS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
  "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
  "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_HTTP_PROXY",
  "CLAUDE_CODE_HTTPS_PROXY",
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
];
/** What it presents there. The node never copies the operator's (ADR-0004). */
const SECRET = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_AWS_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
];
/**
 * Claude Code asks before it takes this one, and takes none written while it is open.
 * A project's own programs read it too, so it is held only where the project sets it.
 */
const ASKED = "ANTHROPIC_API_KEY";
const HELPER = "apiKeyHelper";
export const NAMES = new Set([...ADDRESS, ...SECRET, ASKED]);
/** Others of their kind, so that one not known here is held where a project sets it. */
export const ALIKE =
  /^(ANTHROPIC_(?!\w*MODEL|BETAS$|LOG$)|CLAUDE_CODE_(USE|SKIP)_\w*(AUTH|AWS|BEDROCK|CLOUD|FOUNDRY|GATEWAY|MANTLE|VERTEX))/;
/** No settings file is near this. */
const MAX_BYTES = 4_000_000;

/** A setting of a project that picks the account or the address, and the file it is in. */
export type ProjectSetting = { file: string; name: string };
type Found = ProjectSetting & { value: string };

/** The command-line settings that hold the account and the address for a session. */
export type Pins = { env: Record<string, string>; [HELPER]?: string };

export class ProjectAccountConflict extends Error {
  readonly code = "project_account";
  constructor(found: ProjectSetting[], folder: string, acceptable: boolean) {
    super(
      `This project sets ${told(found)}, which you set for your own Claude Code too. Remove it from the project${acceptable ? `, or use the project's: ${acceptCommand(folder)}` : ""}.`,
    );
  }
}

const told = (found: ProjectSetting[]) =>
  found.map(({ name, file }) => `${name} (${file})`).join(", ");

const acceptCommand = (folder: string) =>
  `devpit-node config set project-accounts.add ${shellQuote(folder)}`;

/** An address may carry a password or a token, and the command that prints a key may hold it. */
const holdsSecret = (name: string, value = ""): boolean =>
  ADDRESS.includes(name)
    ? /(_URL|_PROXY)$/i.test(name) && /[@?]/.test(value)
    : name !== HELPER || /sk-|[\w-]{32}/.test(value);

/** A settings file's text. Never a device or a pipe: the project may have put one there. */
export async function textOf(path: string, max = MAX_BYTES): Promise<string | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
  if (!file) return undefined;
  try {
    const { size } = await file.stat().then((info) => (info.isFile() ? info : { size: Infinity }));
    if (size > max) return undefined;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);
    // As Claude Code reads it.
    const wide = bytesRead > 1 && buffer[0] === 0xff && buffer[1] === 0xfe;
    return buffer.toString(wide ? "utf16le" : "utf8", 0, bytesRead).replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  } finally {
    await file.close().catch(() => {});
  }
}

/** The names above a settings file sets. What is not valid JSON, Claude Code does not take either. */
async function named(path: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let data: unknown;
  try {
    data = JSON.parse((await textOf(path)) ?? "");
  } catch {
    return out;
  }
  if (typeof data !== "object" || data === null) return out;
  const { env, [HELPER]: helper } = data as Record<string, unknown>;
  if (typeof helper === "string") out.set(HELPER, helper);
  if (typeof env === "object" && env !== null)
    for (const [name, value] of Object.entries(env))
      if (NAMES.has(name) || ALIKE.test(name)) out.set(name, String(value));
  return out;
}

/** The folder of the repository `folder` is in, itself when in none, and for a worktree its main checkout. */
export async function repositoryRoots(folder: string): Promise<{ root: string; main: string }> {
  for (let at = folder; ; at = dirname(at)) {
    const git = join(at, ".git");
    if (existsSync(git)) {
      const main = /^gitdir: (.+)\/\.git\/worktrees\/[^/]+\s*$/.exec(
        (await textOf(git)) ?? "",
      )?.[1];
      const full = main && resolve(at, main);
      // The project wrote it: on Windows one not on a drive here is not looked at, and is none.
      const real = full && windows ? tryCanonical(full) : full;
      return { root: at, main: real || at };
    }
    if (dirname(at) === at) return { root: folder, main: folder };
  }
}

/** What the project of `folder` sets, the file that wins last. Its root's local file counts in every folder of it. */
async function projectSettings(folder: string): Promise<Found[]> {
  const { root, main } = await repositoryRoots(folder);
  const files = [
    ...new Set([
      join(folder, ".claude", "settings.json"),
      join(main, ".claude", "settings.local.json"),
      join(root, ".claude", "settings.local.json"),
      join(folder, ".claude", "settings.local.json"),
    ]),
  ];
  const found: Found[] = [];
  for (const path of files) {
    const file = stripControl(relative(root, path));
    for (const [name, value] of await named(path)) found.push({ file, name, value });
  }
  return found;
}

const accepted = z.object({ salt: z.string(), projects: z.record(z.string(), z.string()) });

/**
 * The projects whose own account and address the operator accepted, on the node
 * only: each as it was then, so a change is accepted again. No value is kept.
 */
export class ProjectAccounts {
  constructor(private readonly path: string) {}

  /** Those accepted as they are now. */
  async list(): Promise<string[]> {
    const kept = await this.read();
    const now = await Promise.all(
      Object.keys(kept.projects).map(async (folder) => {
        const same = this.digest(kept.salt, await projectSettings(folder));
        return kept.projects[folder] === same ? [folder] : [];
      }),
    );
    return now.flat();
  }

  /** Accepts what the project of `folder` sets now; answers what that is. */
  async accept(folder: string): Promise<ProjectSetting[]> {
    const found = await projectSettings(folder);
    if (!found.length) return [];
    const { salt, projects } = await this.read();
    await this.write({ salt, projects: { ...projects, [folder]: this.digest(salt, found) } });
    return found.map(({ file, name }) => ({ file, name }));
  }

  async remove(folder: string): Promise<boolean> {
    const { salt, projects } = await this.read();
    const { [folder]: gone, ...left } = projects;
    if (gone === undefined) return false;
    await this.write({ salt, projects: left });
    return true;
  }

  /** Whether `found` is what was accepted for `folder`. */
  async has(folder: string, found: Found[]): Promise<boolean> {
    const { salt, projects } = await this.read();
    return Object.hasOwn(projects, folder) && projects[folder] === this.digest(salt, found);
  }

  private digest(salt: string, found: Found[]): string {
    const told = found.map(({ file, name, value }) => JSON.stringify([file, name, value])).sort();
    return createHash("sha256")
      .update(`${salt}\n${told.join("\n")}`)
      .digest("hex");
  }

  private async read(): Promise<z.infer<typeof accepted>> {
    const parsed = accepted.safeParse(await readJson(this.path).catch(() => undefined));
    return parsed.success ? parsed.data : { salt: randomBytes(16).toString("hex"), projects: {} };
  }

  private write(data: z.infer<typeof accepted>): Promise<void> {
    return writePrivateFile(this.path, `${JSON.stringify(data, null, 2)}\n`);
  }
}

/** How a session was opened: what an open one is told rests on it. */
export type HeldAccount = {
  /** Names left out of its pins, as they hold a secret or the project's was accepted. */
  unheld: string[];
  /** The operator's address or proxy holds a secret a project's could send elsewhere, so none is loaded. */
  alone: boolean;
};

/**
 * What to tell the operator of what the project of `folder` sets and they did
 * not accept. `unheld` is what the session was opened without holding.
 */
export async function accountNotice(
  folder: string,
  accounts: Pick<ProjectAccounts, "has"> | undefined,
  { unheld, alone }: HeldAccount,
): Promise<string | undefined> {
  if (alone)
    return "devpit: the address or the proxy you set for your Claude Code holds a secret, so this project's settings were not loaded.";
  const found = await projectSettings(folder);
  if (!found.length || (await accounts?.has(folder, found))) return undefined;
  const ignored = found.filter(({ name }) => !unheld.includes(name));
  const used = found.filter(({ name }) => unheld.includes(name));
  const parts = [
    ignored.length &&
      `This project's settings do not change the Claude account or address. Ignored: ${told(ignored)}.`,
    used.length &&
      `This project now sets ${told(used)}, which this session may be using. Remove it, and open the session again.`,
    ignored.length &&
      accounts &&
      `To use the project's, run on this computer: ${acceptCommand(folder)}`,
  ];
  return `devpit: ${parts.filter(Boolean).join(" ")}`;
}

/**
 * Holds a session to the operator's account and address, whatever its project's
 * settings say, then or while it is open: Claude Code takes the command line's
 * settings over a project's, and a company's managed ones over both.
 */
export async function holdAccount(session: {
  folder: string;
  /** Claude Code's config folder, with the operator's own settings. */
  configDir: string;
  /** The environment it runs with. */
  env: Env;
  /** What the operator accepted; none for a session on a profile chosen by name. */
  accounts?: Pick<ProjectAccounts, "has"> | undefined;
}): Promise<
  HeldAccount & {
    pins: Pins;
    /** For a run nobody can answer: there Claude Code takes a project's key without asking. */
    unasked: Pins;
    /** What the project sets to no effect. */
    ignored: ProjectSetting[];
  }
> {
  const { folder, env } = session;
  const own = await named(join(session.configDir, "settings.json"));
  const found = await projectSettings(folder);
  const taken = found.length > 0 && ((await session.accounts?.has(folder, found)) ?? false);
  const project = new Map(found.map(({ name, value }) => [name, value]));
  // Programs read a proxy's name in either case, and some take an empty one for none.
  const said = (name: string) => own.get(name) ?? (env[name] || undefined);
  const theirs = (name: string) =>
    said(name) ??
    (/_proxy$/i.test(name)
      ? said(name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase())
      : undefined);
  if (!taken) {
    // A secret of the operator's is not copied here to hold it: the project's must go.
    const clash = found.filter(
      ({ name }) => theirs(name) !== undefined && holdsSecret(name, theirs(name)),
    );
    if (clash.length)
      throw new ProjectAccountConflict(clash, folder, session.accounts !== undefined);
  }
  const held = new Map<string, string>();
  const unheld: string[] = [];
  for (const name of new Set([...NAMES, HELPER, ...project.keys()])) {
    const address = ADDRESS.includes(name) || name === HELPER;
    const accepted = taken ? project.get(name) : undefined;
    const value = accepted ?? theirs(name) ?? "";
    if (accepted !== undefined ? address : !value || !holdsSecret(name, value))
      held.set(name, value);
    else unheld.push(name);
  }
  // Its own programs read it: emptied only where the project sets it for Claude Code too.
  if (!project.has(ASKED)) held.delete(ASKED);
  const { [HELPER]: helper = "", ...pinned } = Object.fromEntries(held);
  const pins: Pins = { env: pinned, ...(held.has(HELPER) ? { [HELPER]: helper } : {}) };
  const asked: Record<string, string> = unheld.includes(ASKED) ? {} : { [ASKED]: "" };
  return {
    pins,
    unasked: { ...pins, env: { ...asked, ...pinned } },
    ignored: taken ? [] : found.map(({ file, name }) => ({ file, name })),
    unheld,
    // Over plain HTTP, a proxy reads what goes through it.
    alone:
      unheld.some((name) => ADDRESS.includes(name) && !/_proxy$/i.test(name)) ||
      (unheld.some((name) => /_proxy$/i.test(name)) &&
        [...held].some(([name, value]) => name.endsWith("_URL") && /^http:/i.test(value))),
  };
}
