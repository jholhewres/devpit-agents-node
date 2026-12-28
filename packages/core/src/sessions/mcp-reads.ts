import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CHANGES, LOOKS, saysChanges, THINGS, wordsOf } from "@devpit/protocol/tool-words";

// The guard runs before every tool call: no zod here, and of the protocol only files with none.

/** A tool of another MCP server, by the whole name Claude Code calls it. */
const NAME = /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/;
/** What a name alone says plainly: `query`, `fetch`, `read` and `view` take a text or an address that may do more. */
const PLAIN = /^(?:count|describe|find|get|list|lookup|search|show)$/;
/** The open web, where what was read could leave. */
const WEB = /^(?:url|urls|uri|web|webpage|website|webhook|browser|http|https)$/;
/** What else a server that says a tool only reads may call it by. */
const TELLS = /^(?:discover|info|status|whoami)$/;

/** Why a tool may not run unasked, if it may not. */
export function refusedRead(name: string): "name" | "changes" | undefined {
  if (!NAME.test(name)) return "name";
  return saysChanges(name.slice(name.indexOf("__", 5) + 2)) ? "changes" : undefined;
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
  const words = wordsOf(tool);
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

/**
 * What only reads in servers this node knows, each by the plugin that brings it: its marketplace
 * has to be that very one, so a plugin of the same name from elsewhere is not it. What a server
 * says of its own tools counts for nothing here.
 */
export const KNOWN_READERS: {
  plugin: string;
  from: { repo: string } | { home: string };
  server: string;
  args: string[];
  /** Its server may also be the person's own of that name, when it runs the very same file. */
  own?: true;
  reads: string[];
  /** Arguments with which a read reaches further, so it asks. */
  asksWith?: string[];
}[] = [
  {
    plugin: "anchored",
    from: { repo: "jholhewres/anchored" },
    server: "anchored",
    args: [],
    own: true,
    // It sends what is searched for to the remote named here.
    asksWith: ["remote"],
    reads: ["context", "ctx_search", "kg_query", "list", "search", "stats"].map(
      (name) => `anchored_${name}`,
    ),
  },
  {
    plugin: "devpit",
    // Written there by the devpit app, for its own Claude Code sessions.
    from: { home: ".devpit/claude-plugin" },
    server: "devpit",
    args: ["mcp"],
    reads: [
      ...["agents", "artifacts", "board", "briefing", "card", "context", "devflow_skill"],
      ...["devflow_status", "heartbeat_status", "projects", "reminders"],
      ...["schedules", "session_screen", "session_transcript", "sessions"],
    ].map((name) => `devpit_${name}`),
  },
];

/** How the tools of a known plugin's server begin. */
export const readerName = ({ plugin, server }: { plugin: string; server: string }) =>
  `plugin_${plugin}_${server}`;

/** Whether a tool is one that only reads, of a known server found to be itself (`readers`). */
export const isKnownRead = (tool: string, input: unknown, readers: readonly string[]): boolean =>
  KNOWN_READERS.some(
    (each) =>
      [readerName(each), ...(each.own ? [each.server] : [])].some(
        (name) =>
          readers.includes(name) && each.reads.some((read) => tool === `mcp__${name}__${read}`),
      ) &&
      !each.asksWith?.some(
        (name) => typeof input !== "object" || input === null || Object.hasOwn(input, name),
      ),
  );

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
