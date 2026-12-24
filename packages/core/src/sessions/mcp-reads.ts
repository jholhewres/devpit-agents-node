import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// The guard runs before every tool call: no zod and no protocol here.

/** A tool of another MCP server, by the whole name Claude Code calls it. */
const NAME = /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/;
/** What a tool that changes something is called by, whatever its server says of it. */
export const CHANGES = new Set(
  `accept activate add answer append apply approve archive assign attach authenticate authorize ban batch block bulk
  book buy call cancel change charge checkout clear click clone close comment commit complete
  configure connect convert copy create deactivate decline delete deploy destroy disable disconnect
  dismiss drag drop duplicate edit empty enable erase eval evaluate exec execute fill finish forget
  generate grant handoff import increment insert install invite invoke issue join kill launch leave link lock
  login logout mark merge message migrate modify mount move mutate mute navigate open patch pause pay pin place play post
  press propose provision publish purchase purge push put react reassign reboot refund register reject release remove rename
  reopen replace reply reset resolve restart restore resume retry revoke rollback rotate run save scale schedule sell send
  set share sign spawn start stop store submit subscribe swap switch sync tap terminate toggle
  transfer transition trigger truncate type unarchive unlink unlock unpin unpublish unsubscribe update upgrade upload
  upsert wipe withdraw write`.split(/\s+/),
);

/** Of those, the ones that also name a thing: `get_issue` changes none. */
const THINGS = new Set(
  "answer batch block book bulk charge comment commit import issue link merge message order place post purchase push reply release run scale share store submit transfer trigger type".split(
    " ",
  ),
);
const LOOKS = /^(?:count|describe|fetch|find|get|list|lookup|query|read|search|show|view)$/;

/** What a name alone says plainly: `query`, `fetch`, `read` and `view` take a text or an address that may do more. */
const PLAIN = /^(?:count|describe|find|get|list|lookup|search|show)$/;
/** The open web, where what was read could leave. */
const WEB = /^(?:url|urls|uri|web|webpage|website|webhook|browser|http|https)$/;
/** What else a server that says a tool only reads may call it by. */
const TELLS = /^(?:discover|info|status|whoami)$/;

const wordsOf = (tool: string) =>
  tool
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, (_, end, next, last) =>
      last ? `${last}_` : `${end}_${next}`,
    )
    .toLowerCase()
    .split(/[^a-z]+/);

/** Why a tool may not run unasked, if it may not. */
export function refusedRead(name: string): "name" | "changes" | undefined {
  if (!NAME.test(name)) return "name";
  const tool = name.slice(name.indexOf("__", 5) + 2);
  const words = wordsOf(tool).filter(Boolean);
  // `find_and_run` does both.
  const looks = LOOKS.test(words[0] ?? "") && !words.includes("and");
  return words.some((word) => CHANGES.has(word) && !(looks && THINGS.has(word)))
    ? "changes"
    : undefined;
}

/** What a server says of one of its tools. What it does not say reads as `false`. */
export type ToolHint = { readOnly: boolean; destructive: boolean };

/**
 * Whether a tool of the CLI's own servers only reads, by its name without the server's and
 * by what its server says of it. Both have to agree: its word lets no name through that does
 * not say so too. One that marks none of its tools (`marks`) has only the names, and then only
 * the plain ones count. In doubt it writes.
 */
export function readsOnly(tool: string, says?: ToolHint, marks = false): boolean {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(tool) || says?.destructive) return false;
  const words = wordsOf(tool).filter(Boolean);
  if (words.some((word) => word === "and" || word === "or" || word === "then")) return false;
  const read = says?.readOnly === true;
  // `chat_message_search` looks too, but only its server's word tells that from a name alone.
  const looks = read
    ? words.some((word) => LOOKS.test(word) || TELLS.test(word))
    : PLAIN.test(words[0] ?? "") && !words.some((word) => WEB.test(word));
  if (words.some((word) => CHANGES.has(word) && !(looks && THINGS.has(word)))) return false;
  return looks && (read || !marks);
}

/** Whether a person let this very tool run unasked: the whole name, and one that changes nothing. */
export const mayReadUnasked = (tool: string, allowed: readonly string[] = []): boolean =>
  allowed.includes(tool) && refusedRead(tool) === undefined;

/** The tools let run unasked, as the file says now; none when it cannot be read. */
export function unaskedTools(path: string): string[] {
  try {
    const { tools } = JSON.parse(readFileSync(path, "utf8")) as { tools?: unknown };
    return Array.isArray(tools) ? tools.filter((one) => typeof one === "string") : [];
  } catch {
    return [];
  }
}

/** A server's name as Claude Code puts it in those of its tools. */
export const inToolName = (server: string) =>
  server === ANY_SERVER ? server : server.replace(/[^A-Za-z0-9_-]/g, "_");

/** Each folder from `folder` up to `last`, or to the disk's root. */
export function* upFrom(folder: string, last?: string): Generator<string> {
  for (let at = folder; ; at = dirname(at)) {
    yield at;
    if (at === last || at === dirname(at)) return;
  }
}

/** Any server: what the folder names could not be told. */
export const ANY_SERVER = "*";

const textIn = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    return (error as { code?: string }).code === "ENOENT" ? undefined : "unread";
  }
};

/** More files that define agents than are looked into. */
const MAX_AGENTS = 500;

/** What the files that define agents below `.claude/agents` say; nothing when they are too many to tell. */
function agentsIn(dir: string): string[] | undefined {
  try {
    const files = readdirSync(join(dir, "agents"), { recursive: true, encoding: "utf8" }).filter(
      (name) => /\.md$/i.test(name),
    );
    if (files.length > MAX_AGENTS) return undefined;
    return files.flatMap((name) => textIn(join(dir, "agents", name)) ?? []);
  } catch {
    return [];
  }
}

/**
 * The names of the MCP servers a folder, or one above it, brings: its own, its
 * plugins' and its agents'. The person's own settings, in their home, are not its.
 */
export function serversOf(folder: string): string[] {
  const named = (path: string, key: string): string[] => {
    const text = textIn(path);
    if (text === undefined) return [];
    try {
      return Object.keys(((JSON.parse(text) as Record<string, unknown>)[key] ?? {}) as object);
    } catch {
      return [ANY_SERVER];
    }
  };
  return [...upFrom(folder)].flatMap((at) => {
    const own = join(at, ".claude");
    const servers = named(join(at, ".mcp.json"), "mcpServers");
    if (at === homedir()) return servers;
    const plugins = ["settings.json", "settings.local.json"]
      .flatMap((file) => named(join(own, file), "enabledPlugins"))
      .map((one) => (one === ANY_SERVER ? one : `plugin_${one.split("@")[0]}`));
    // YAML may spell the word in escapes.
    const agents = agentsIn(own)?.some((text) => /mcpServers|\\[xuU]/.test(text)) ?? true;
    return [...servers, ...plugins, ...(agents ? [ANY_SERVER] : [])];
  });
}

/** Whether a tool may be of one of these servers: another one of the same name. A plugin's come after its own name. */
export const isBrought = (tool: string, servers: readonly string[]) =>
  servers.some(
    (name) =>
      name === ANY_SERVER ||
      (name !== "" && tool.startsWith(`mcp__${name}${name.startsWith("plugin_") ? "_" : "__"}`)),
  );

/** Whether an agent of this name may be defined to work in a copy of the repository. */
export const makesCopy = (
  agent: string,
  folder: string,
  configDir = join(homedir(), ".claude"),
): boolean =>
  [...[...upFrom(folder)].map((at) => join(at, ".claude")), configDir]
    .map(agentsIn)
    .some(
      (texts) =>
        !texts ||
        texts.some((text) => text.includes(agent) && /isolation["']?\s*:|\\[xuU]/.test(text)),
    );
