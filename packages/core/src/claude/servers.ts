import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { type CliServer, cliServer } from "@devpit/protocol";
import { z } from "zod";
import { type Exec, exec } from "../exec.ts";
import type { Logger } from "../logger.ts";
import { passesFor } from "../mcp/names.ts";
import { isBrought, KNOWN_READERS, readerName, serversOf } from "../sessions/mcp-reads.ts";
import { type SourceChoice, settingSources } from "../sessions/sources.ts";
import { checkProgram, programIn } from "./commands.ts";

/** The CLI tries each remote server before it answers: with dozens of them, over a minute. Nobody waits for it. */
const LIST_MS = 4 * 60_000;
/** With all it has denied it tries none. */
const QUICK_MS = 30_000;
const FRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_ROUNDS = 4;
/** How long what was found of the known servers holds: a plugin may be changed meanwhile. */
const READERS_FRESH_MS = 60_000;

/** How a line of the list ends, as Claude Code 2.1.346 writes it, for a server it tried. */
const TRIED =
  / - (?:✔ Connected|✘ (?:Failed to connect|Connection error)|! (?:Needs authentication|Connected))(?: .*)?$/u;
/** And for one it did not: in a folder not trusted, not approved, not set up or disabled. */
const NOT_TRIED = / - (?:- Not (?:checked|configured)|⏸ Pending approval|⊘ Disabled)(?: .*)?$/u;

/** What Claude Code says of its own config, before or after the list: of no server. */
const NOTICE =
  /^(?:\s*$|\s+[└├│]|Checking MCP server|MCP config diagnostics|For help configuring MCP servers|\[(?:Has|Contains) [a-z ]+\] |Location: )/u;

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
  const status = NOT_TRIED.test(line)
    ? undefined
    : / - ✔ /u.test(line)
      ? "connected"
      : / - ! Needs authentication/u.test(line)
        ? "needs_auth"
        : "failed";
  return cliServer.safeParse({ name, transport, scope, ...(status ? { status } : {}) }).data;
}

/**
 * The servers in what `claude mcp list` prints, and whether it started any to
 * list them; undefined when it is no list. A line that is not understood is left
 * out alone, with the next one that ends as a server's does: a command printed
 * over lines ends there, and what is taken from it would leave as a name.
 */
export function parseServers(
  printed: string,
): { servers: CliServer[]; started: boolean } | undefined {
  const said = printed.split("\n").filter((line) => !NOTICE.test(line));
  if (said.length === 1 && said[0]?.startsWith("No MCP servers"))
    return { servers: [], started: false };
  const found = new Map<string, CliServer>();
  let started = false;
  let open = false;
  for (const line of said) {
    const ends = TRIED.test(line) || NOT_TRIED.test(line);
    const server = open ? undefined : serverIn(line);
    open = !ends;
    if (!server) continue;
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
  /** The last try did not bring a list: this is what an older one said. */
  failed?: true;
  /**
   * The names it keeps back: a plugin's server that runs the same thing as a
   * listed one is not shown, and starts in its place once that one is denied.
   * Left out when they could not be learned.
   */
  hidden?: string[];
};

const plugins = z.array(
  z.object({
    id: z.string().optional(),
    scope: z.string().optional(),
    enabled: z.boolean().optional(),
    mcpServerNamespace: z.string().optional(),
    mcpServers: z.record(z.string(), z.unknown()).optional(),
  }),
);

const marketplaces = z.array(
  z.object({
    name: z.string(),
    source: z.string(),
    repo: z.string().optional(),
    path: z.string().optional(),
  }),
);
const program = z.object({ command: z.string(), args: z.array(z.string()).default([]) });

/** The devpit app's own program, wherever it is installed. */
const DEVPIT_APP = /^devpit(?:[\w.-]*\.AppImage)?$/i;

/** A known plugin that is here and itself, and what it runs. */
export type Reader = {
  name: string;
  server: string;
  command: string;
  args: string[];
  own: boolean;
};

/**
 * Which of the servers this node knows the reads of are here, and themselves: a plugin its
 * person installed for all folders, from its own marketplace, and the only one of that name.
 */
export function readersIn(listed: string, markets: string, home: string): Reader[] {
  const all = plugins.parse(JSON.parse(listed));
  const places = marketplaces.parse(JSON.parse(markets));
  return KNOWN_READERS.flatMap(({ plugin, from, server, args, own: also }) => {
    const [own, ...more] = all.filter(
      ({ id, mcpServerNamespace: space }) => space === plugin || id?.split("@")[0] === plugin,
    );
    if (!own || more.length || own.id !== `${plugin}@${plugin}`) return [];
    if (own.scope !== "user" || own.enabled !== true || own.mcpServerNamespace !== plugin)
      return [];
    const runs = program.safeParse(own.mcpServers?.[server]).data;
    if (!runs || !Bun.deepEquals(runs.args, args)) return [];
    const [place, ...others] = places.filter(({ name }) => name === plugin);
    if (!place || others.length) return [];
    const itself =
      "repo" in from
        ? place.source === "github" && place.repo === from.repo && runs.command === server
        : place.source === "directory" &&
          place.path === join(home, from.home) &&
          isAbsolute(runs.command) &&
          DEVPIT_APP.test(basename(runs.command));
    return itself
      ? [{ name: readerName({ plugin, server }), server, ...runs, own: also === true }]
      : [];
  });
}

/**
 * What a server of the person's own runs, as `claude mcp get` says; nothing for one that is
 * remote, or of a folder, or that is given variables: they may change what it does.
 */
export function ownServerIn(printed: string): { command: string; args: string } | undefined {
  const said = (name: string) => {
    const found = [...printed.matchAll(new RegExp(`^  ${name}: ?(.*)$`, "gm"))];
    return found.length > 1 ? undefined : (found[0]?.[1]?.trim() ?? "");
  };
  const command = said("Command");
  const args = said("Args");
  if (/^ {2}Environment:/m.test(printed)) return undefined;
  if (!said("Scope")?.startsWith("User config") || said("Type") !== "stdio") return undefined;
  return command && args !== undefined ? { command, args } : undefined;
}

/** The very file a command runs. */
function fileOf(command: string, path: string | undefined): string | undefined {
  try {
    const found = isAbsolute(command)
      ? command
      : !/[\\/]/.test(command) && Bun.which(command, { PATH: path ?? "" });
    return found ? realpathSync(found) : undefined;
  } catch {
    return undefined;
  }
}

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
  private readonly readersOf = new Map<string, { names: string[]; until: number }>();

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

  /** What it had as last listed, at once; asked again behind the caller's back when that is old. */
  last(): OwnServers | undefined {
    void this.look().catch(() => {});
    return this.found;
  }

  /**
   * All it has at this moment, for a launch that leaves some out; undefined
   * when that cannot be told. With `folder`, also the names of every plugin's
   * server there, since a folder may enable plugins of its own.
   */
  async known(folder?: string): Promise<{ listed: string[]; hidden: string[] } | undefined> {
    const found = this.found?.hidden ? this.found : await this.look();
    if (!found?.hidden) return undefined;
    // With all it had denied, the CLI lists only what came since, and asks no server for it.
    const listed = found.servers.map((s) => s.name);
    const since = await this.list([...listed, ...found.hidden]);
    if (!since) return undefined;
    if (since.servers.length) this.askAt = 0;
    const more = folder ? await this.pluginsIn(folder) : [];
    if (!more) return undefined;
    // One that came since may be new, or a copy of another: out of this launch, until it is listed.
    const names = [...found.hidden, ...since.servers.map((s) => s.name), ...more];
    return { listed, hidden: [...new Set(names)].filter((name) => !listed.includes(name)) };
  }

  /**
   * Of the servers whose reads this node knows, those that are here and themselves
   * (`readersIn`), as their tools' names have them. The person's own of that name counts when,
   * in this folder, it is theirs and runs the file the plugin does. That is asked with the
   * settings the session loads (`sources`), and never where the folder brings one of that name:
   * the CLI starts a server to tell of it. Without `sources`, it is not asked.
   */
  async readers(folder: string, sources?: SourceChoice): Promise<string[]> {
    const key = `${sources ?? ""}\n${folder}`;
    const kept = this.readersOf.get(key);
    if (kept && Date.now() < kept.until) return kept.names;
    const env = this.options.env;
    const names: string[] = [];
    try {
      const [listed, markets] = await Promise.all([
        this.run(["plugin", "list", "--json"], "/", QUICK_MS),
        this.run(["plugin", "marketplace", "list", "--json"], "/", QUICK_MS),
      ]);
      for (const each of readersIn(listed ?? "", markets ?? "", env.HOME || homedir())) {
        names.push(each.name);
        if (!each.own || !sources) continue;
        if (isBrought(`mcp__${each.server}__`, serversOf(folder))) continue;
        const only = sources === "user" ? { enableAllProjectMcpServers: false } : {};
        const as = ["--setting-sources", settingSources(sources), "--settings"];
        const printed = await this.run(
          [...as, JSON.stringify(only), "mcp", "get", each.server],
          folder,
          QUICK_MS,
        );
        const theirs = printed && ownServerIn(printed);
        const file = fileOf(each.command, env.PATH);
        if (theirs && theirs.args === each.args.join(" ") && file)
          if (fileOf(theirs.command, env.PATH) === file) names.push(each.server);
      }
    } catch {
      // What was not told of is asked about.
    }
    this.readersOf.set(key, { names, until: Date.now() + READERS_FRESH_MS });
    return names;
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
    const printed = await this.run([...args, "mcp", "list"], "/", LIST_MS);
    if (!printed || !parseServers(printed)) return found;
    for (const line of printed.split("\n")) {
      const [, name = "", address = ""] = /^([\w-]+): (https:\/\/\S+) \(HTTP\) - /.exec(line) ?? [];
      if (names.includes(name) && URL.canParse(address)) found.set(name, address);
    }
    return found;
  }

  private async run(args: string[], cwd: string, timeoutMs: number): Promise<string | undefined> {
    const bin = this.options.bin();
    if (!bin) return undefined;
    if (
      !(await checkProgram(this.options.env).then(
        () => true,
        () => false,
      ))
    )
      return undefined;
    const result = await (this.options.exec ?? exec)([programIn(this.options.env, bin), ...args], {
      env: this.options.env,
      cwd,
      timeoutMs,
    }).catch(() => undefined);
    return result?.code === 0 ? result.stdout : undefined;
  }

  private async list(without: string[]) {
    const settings = JSON.stringify(withoutServers(without, []));
    const args = without.length ? ["--settings", settings] : [];
    const printed = await this.run(
      [...args, "mcp", "list"],
      "/",
      without.length ? QUICK_MS : LIST_MS,
    );
    return printed === undefined ? undefined : parseServers(printed);
  }

  /** The names its plugins' servers have in a folder, whether or not they are enabled there. */
  private async pluginsIn(folder: string): Promise<string[] | undefined> {
    const printed = await this.run(["plugin", "list", "--json"], folder, QUICK_MS);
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
    // The last good list goes on, with what it hid: a launch asks what came since.
    if (!first) this.found = { servers: [], ...this.found, failed: true };
    else {
      const kept = hidden ?? this.found?.hidden;
      this.found = { servers: first.servers, ...(kept ? { hidden: kept } : {}) };
    }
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
};

/**
 * Which of the CLI's own servers a session loads: all but those switched off for it and
 * what they hid. None when the node cannot tell what it has, for one could start in the
 * place of a server switched off.
 */
export async function ownServers(input: {
  off: string[] | undefined;
  given: string[];
  own: Pick<CliServers, "known"> | undefined;
  folder?: string | undefined;
  /** A folder may bring servers that nobody was told of yet. */
  hides?: boolean;
  logger: Logger;
  /** Whose launch it is, for the log. */
  of: Record<string, string | undefined>;
}): Promise<OwnLoaded> {
  const { off = [], given, own, logger, of } = input;
  const known = off.length && !input.hides ? await own?.known(input.folder) : undefined;
  if (off.length && !known) {
    const why = "what the CLI has could not be told";
    logger.warn("loading none of the CLI's own MCP servers", { ...of, why });
    return { settings: {}, strict: true };
  }
  logger.info("loading the CLI's own MCP servers", { ...of, leftOut: off.length });
  return { settings: withoutServers([...off, ...(known?.hidden ?? [])], given), strict: false };
}

/**
 * The names a turn leaves out before its CLI starts, by the last list: those switched off
 * with what they hid, and any that passes for a server the turn is given, whose tools run
 * unasked. What the list does not know yet is caught once the CLI says what it has (`straysIn`).
 */
export function leftOut(off: string[], given: string[], last: OwnServers | undefined): string[] {
  const all = [...(last?.servers ?? []).map((s) => s.name), ...(last?.hidden ?? [])];
  return [
    ...off,
    ...(off.length ? (last?.hidden ?? []) : []),
    ...all.filter((name) => passesFor(name, given)),
  ];
}

/**
 * Of the servers a turn's CLI says it has, those it must do without: one switched off, one
 * that passes for a server it is given and, while something is switched off, one no list
 * told of, since it may stand in for that one.
 */
export function straysIn(
  names: string[],
  turn: { off: string[]; given: string[]; last: OwnServers | undefined },
): string[] {
  const { off, given, last } = turn;
  const listed = last?.servers.length ? last.servers.map((s) => s.name) : undefined;
  // Only a plugin's or the account's server is started in the place of another.
  const unknown = (name: string) =>
    listed ? !listed.includes(name) : /^(?:plugin:|claude\.ai )/.test(name);
  return names.filter(
    (name) =>
      !given.includes(name) &&
      (off.includes(name) || passesFor(name, given) || (off.length > 0 && unknown(name))),
  );
}
