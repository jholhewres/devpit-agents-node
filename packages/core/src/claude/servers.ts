import { type CliServer, cliServer } from "@devpit/protocol";
import { z } from "zod";
import { type Exec, exec } from "../exec.ts";
import type { Logger } from "../logger.ts";

/** The CLI tries each remote server before it answers. */
const LIST_MS = 60_000;
const FRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_ROUNDS = 4;

/** How a line of the list ends, as Claude Code 2.1.346 writes it, for a server it tried. */
const TRIED =
  / - (?:✔ Connected|✘ (?:Failed to connect|Connection error)|! (?:Needs authentication|Connected))(?: .*)?$/u;
/** And for one it did not: in a folder not trusted, not approved, not set up or disabled. */
const NOT_TRIED = / - (?:- Not (?:checked|configured)|⏸ Pending approval|⊘ Disabled)(?: .*)?$/u;

/** One line of the list: `NAME: WHAT IT RUNS [(HTTP|SSE)] - HOW IT IS`. */
function serverIn(line: string): CliServer | undefined {
  const at = line.indexOf(": ");
  if (at < 1 || !(TRIED.test(line) || NOT_TRIED.test(line))) return undefined;
  const name = line.slice(0, at).trim();
  const target = line.slice(at + 2);
  const marks = [...target.matchAll(/ \((HTTP|SSE)\) - /g)];
  const mark = marks.at(-1)?.[1];
  const transport = mark === "SSE" ? "sse" : mark || /^https?:\/\//.test(target) ? "http" : "stdio";
  const scope = name.startsWith("plugin:")
    ? "plugin"
    : name.startsWith("claude.ai ")
      ? "account"
      : "user";
  return cliServer.safeParse({ name, transport, scope }).data;
}

/**
 * The servers in what `claude mcp list` prints, and whether it started any to
 * list them. Undefined when one line of it is not understood: that could be
 * part of a command, and what is taken from it would leave as a name.
 */
export function parseServers(
  printed: string,
): { servers: CliServer[]; started: boolean } | undefined {
  const said = printed
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("Checking MCP server"));
  if (said.length === 1 && said[0]?.startsWith("No MCP servers"))
    return { servers: [], started: false };
  const found = new Map<string, CliServer>();
  let started = false;
  for (const line of said) {
    const server = serverIn(line);
    if (!server) return undefined;
    found.set(server.name, server);
    started ||= server.transport === "stdio" && !NOT_TRIED.test(line);
  }
  return found.size ? { servers: [...found.values()], started } : undefined;
}

export type CliServersOptions = {
  bin: () => string | undefined;
  env: Record<string, string | undefined>;
  exec?: Exec;
  logger?: Logger;
};

export type OwnServers = {
  /** What the CLI lists. */
  servers: CliServer[];
  /**
   * The names it keeps back: a plugin's server that runs the same thing as a
   * listed one is not shown, and starts in its place once that one is denied.
   * Left out when they could not be learned.
   */
  hidden?: string[];
};

const plugins = z.array(
  z.object({
    mcpServerNamespace: z.string().optional(),
    mcpServers: z.record(z.string(), z.unknown()).optional(),
  }),
);

/**
 * The MCP servers the operator's own Claude Code has, as the CLI itself lists
 * them (ADR-0004: its config, which may hold credentials, is never read).
 * Only names leave here. The CLI prints commands and addresses too, so its
 * output is never logged nor kept.
 *
 * It is asked in `/`: it starts no stdio server in a folder the operator has
 * not trusted, and trust is inherited from the folders above. Where `/` itself
 * is trusted it starts them all, so there it is asked once only.
 */
export class CliServers {
  private found: OwnServers | undefined;
  private askAt = 0;
  private asking: Promise<void> | undefined;

  constructor(private readonly options: CliServersOptions) {}

  /** What it has as last listed: the CLI is asked again only when that is old. */
  async look(): Promise<OwnServers | undefined> {
    if (Date.now() >= this.askAt) {
      this.asking ??= this.ask().finally(() => {
        this.asking = undefined;
      });
      await this.asking;
    }
    return this.found;
  }

  /**
   * All it has at this moment, for a launch that leaves some out; undefined
   * when that cannot be told. With `folder`, also the names of every plugin's
   * server there, since a folder may enable plugins of its own.
   */
  async known(folder?: string): Promise<{ listed: string[]; hidden: string[] } | undefined> {
    let found = this.found?.hidden ? this.found : await this.look();
    if (!found?.hidden) return undefined;
    // With all it had denied, the CLI lists only what came since, and asks no server for it.
    const since = await this.list([...found.servers.map((s) => s.name), ...found.hidden]);
    if (!since) return undefined;
    if (since.servers.length) {
      this.askAt = 0;
      found = await this.look();
    }
    const more = folder ? await this.pluginsIn(folder) : [];
    if (!found?.hidden || !more) return undefined;
    const listed = found.servers.map((s) => s.name);
    const hidden = [...new Set([...found.hidden, ...more])].filter((n) => !listed.includes(n));
    return { listed, hidden };
  }

  /**
   * The addresses of these remote servers the operator added to the CLI, for a run that is
   * given them alone; one that is not there, not over https or not theirs is left out. The
   * CLI keeps their logins. An address may hold a secret: it is never logged nor kept.
   */
  async addresses(names: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const known = await this.known();
    if (!known) return found;
    // The others denied, the CLI asks no other server.
    const others = [...known.listed, ...known.hidden].filter((name) => !names.includes(name));
    const settings = JSON.stringify(withoutServers(others, []));
    const args = others.length ? ["--settings", settings] : [];
    const printed = await this.run([...args, "mcp", "list"], "/");
    if (!printed || !parseServers(printed)) return found;
    for (const line of printed.split("\n")) {
      const [, name = "", address = ""] = /^([\w-]+): (https:\/\/\S+) \(HTTP\) - /.exec(line) ?? [];
      if (names.includes(name) && URL.canParse(address)) found.set(name, address);
    }
    return found;
  }

  private async run(args: string[], cwd: string): Promise<string | undefined> {
    const bin = this.options.bin();
    if (!bin) return undefined;
    const result = await (this.options.exec ?? exec)([bin, ...args], {
      env: this.options.env,
      cwd,
      timeoutMs: LIST_MS,
    }).catch(() => undefined);
    return result?.code === 0 ? result.stdout : undefined;
  }

  private async list(without: string[]) {
    const settings = JSON.stringify(withoutServers(without, []));
    const args = without.length ? ["--settings", settings] : [];
    const printed = await this.run([...args, "mcp", "list"], "/");
    return printed === undefined ? undefined : parseServers(printed);
  }

  /** The names its plugins' servers have in a folder, whether or not they are enabled there. */
  private async pluginsIn(folder: string): Promise<string[] | undefined> {
    const printed = await this.run(["plugin", "list", "--json"], folder);
    try {
      return plugins
        .parse(JSON.parse(printed ?? ""))
        .flatMap(({ mcpServerNamespace: space, mcpServers }) =>
          space ? Object.keys(mcpServers ?? {}).map((name) => `plugin:${space}:${name}`) : [],
        );
    } catch {
      return undefined;
    }
  }

  private async ask(): Promise<void> {
    if (!this.options.bin()) return;
    const first = await this.list([]);
    if (first?.started) {
      this.askAt = Number.POSITIVE_INFINITY;
      this.found = { servers: first.servers };
      this.options.logger?.warn(
        "Claude Code trusts the folder /, so it starts its MCP servers to list them: not asking again",
      );
      return;
    }
    const hidden = first && (await this.hiddenBy(first.servers));
    this.askAt = Date.now() + (hidden ? FRESH_MS : RETRY_MS);
    if (!hidden) this.options.logger?.warn("Claude Code did not list its MCP servers fully");
    // An old list may still be shown, but what it hid is not known any more.
    const servers = first?.servers ?? this.found?.servers;
    this.found = servers && { servers, ...(hidden ? { hidden } : {}) };
  }

  /** With all of them denied the CLI lists what they hid, which may hide more in turn. */
  private async hiddenBy(servers: CliServer[]): Promise<string[] | undefined> {
    const known = new Set(servers.map((s) => s.name));
    if (!known.size) return [];
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const left = await this.list([...known]);
      // One that is still there was not left out: this CLI does not keep to the setting.
      if (!left || left.servers.some((s) => known.has(s.name))) return undefined;
      if (!left.servers.length) return [...known].slice(servers.length);
      for (const server of left.servers) known.add(server.name);
    }
    return undefined;
  }
}

/** The name Claude Code gives a server in its tools' names, `mcp__NAME__tool`. */
export function toolPrefix(server: string): string {
  const plain = server.replace(/[^a-zA-Z0-9_-]/g, "_");
  const name = server.startsWith("claude.ai ")
    ? plain.replace(/_+/g, "_").replace(/^_|_$/g, "")
    : plain;
  return `mcp__${name}__`;
}

/**
 * Whether a server of the CLI's own passes for one the process is given: a
 * rule that lets `claude_ai_Mail` run unasked holds for `claude.ai Mail` too.
 */
export function passesFor(own: string, given: string[]): boolean {
  // Of two with the very same name the CLI starts the one it is given. A longer one counts:
  // Claude Code 2.1.346 tells `a__b` and `a_` from `a`, which its documentation does not promise.
  return !given.includes(own) && given.some((name) => toolPrefix(own).startsWith(toolPrefix(name)));
}

/**
 * The setting that leaves servers of the CLI's own out: they are not started,
 * and nothing is written to its config. It holds for every server of that very
 * name, so those the node itself gives the process are never in it.
 */
export function withoutServers(
  off: string[],
  given: string[],
): { deniedMcpServers?: { serverName: string }[] } {
  const names = [...new Set(off)].filter((name) => !given.includes(name));
  return names.length ? { deniedMcpServers: names.map((serverName) => ({ serverName })) } : {};
}

export type OwnLoaded = {
  settings: ReturnType<typeof withoutServers>;
  /** The process is to load none of the CLI's own servers. */
  strict: boolean;
  /** The ones that may start, when the node knows: any other is not expected. */
  expected?: string[];
};

/**
 * Which of the CLI's own servers a process loads: all but those switched off
 * for it and what they hid. None when the node cannot tell what it has, for one
 * could start in the place of a server switched off, or pass for one of
 * `unasked`: the servers the process is given whose tools run unasked and whose
 * names another could have.
 */
export async function ownServers(input: {
  off: string[] | undefined;
  given: string[];
  unasked: string[];
  own: Pick<CliServers, "known"> | undefined;
  folder?: string | undefined;
  logger: Logger;
  /** Whose launch it is, for the log. */
  of: Record<string, string | undefined>;
}): Promise<OwnLoaded> {
  const { off = [], given, unasked, own, logger, of } = input;
  const none = (why: string): OwnLoaded => {
    logger.warn("loading none of the CLI's own MCP servers", { ...of, why });
    return { settings: {}, strict: true, expected: [] };
  };
  const ask = unasked.length > 0 || off.length > 0;
  const known = ask ? await own?.known(off.length ? input.folder : undefined) : undefined;
  if (ask && !known) return none("what the CLI has could not be told");
  const left = (known?.listed ?? []).filter((name) => !off.includes(name));
  // One kept back starts when the one it repeats gives way to a given one of its name.
  const may = off.length ? left : [...left, ...(known?.hidden ?? [])];
  if (may.some((name) => passesFor(name, unasked)))
    return none("one of them has the name of a server the node gives");
  logger.info("loading the CLI's own MCP servers", {
    ...of,
    ...(known ? { servers: left.length } : {}),
    leftOut: off.length,
  });
  return {
    settings: off.length ? withoutServers([...off, ...(known?.hidden ?? [])], given) : {},
    strict: false,
    ...(off.length ? { expected: left } : {}),
  };
}
