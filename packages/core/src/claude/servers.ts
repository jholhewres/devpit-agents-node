import { type CliServer, cliServer } from "@devpit/protocol";
import { type Exec, exec } from "../exec.ts";
import type { Logger } from "../logger.ts";

/** The CLI tries each remote server before it answers. */
const LIST_MS = 60_000;
const FRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const MAX_ROUNDS = 4;

/** One line of the list: `NAME: WHAT IT RUNS [(HTTP|SSE)] - HOW IT IS`. */
function serverIn(line: string): CliServer | undefined {
  const at = line.indexOf(": ");
  if (at < 1 || line.indexOf(" - ", at) < 0) return undefined;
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

/** The servers in what `claude mcp list` prints; undefined when it is not such a list. */
export function parseServers(printed: string): CliServer[] | undefined {
  const found = new Map<string, CliServer>();
  for (const line of printed.split("\n")) {
    const server = serverIn(line);
    if (server) found.set(server.name, server);
  }
  return found.size || /no mcp servers/i.test(printed) ? [...found.values()] : undefined;
}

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

/**
 * The MCP servers the operator's own Claude Code has, as the CLI itself lists
 * them (ADR-0004: its config, which may hold credentials, is never read).
 * Only names leave here. The CLI prints commands and addresses too, so its
 * output is never logged nor kept.
 *
 * It starts no stdio server in a folder the operator has not trusted, and
 * trust is inherited from the folders above: the root has none above it.
 */
export async function cliServers(
  bin: string,
  options: { env: Record<string, string | undefined>; exec?: Exec },
): Promise<OwnServers | undefined> {
  const listed = async (without: string[]) => {
    const settings = JSON.stringify(withoutServers(without, []));
    const cmd = [bin, ...(without.length ? ["--settings", settings] : []), "mcp", "list"];
    const result = await (options.exec ?? exec)(cmd, {
      env: options.env,
      cwd: "/",
      timeoutMs: LIST_MS,
    }).catch(() => undefined);
    return result?.code === 0 ? parseServers(result.stdout) : undefined;
  };
  const servers = await listed([]);
  if (!servers?.length) return servers && { servers, hidden: [] };
  const known = new Set(servers.map((s) => s.name));
  // With all of them denied it lists what they hid, which may hide more in turn.
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const left = await listed([...known]);
    // One that is still there was not left out: this CLI does not keep to the setting.
    if (!left || left.some((s) => known.has(s.name))) return { servers };
    if (!left.length) return { servers, hidden: [...known].slice(servers.length) };
    for (const server of left) known.add(server.name);
  }
  return { servers };
}

export type CliServersOptions = {
  bin: () => string | undefined;
  env: Record<string, string | undefined>;
  exec?: Exec;
  logger?: Logger;
};

/** The operator's own servers, as last listed: the CLI is asked again only when that is old. */
export class CliServers {
  private found: OwnServers | undefined;
  private askAt = 0;
  private asking: Promise<void> | undefined;

  constructor(private readonly options: CliServersOptions) {}

  async look(): Promise<OwnServers | undefined> {
    if (Date.now() >= this.askAt) {
      this.asking ??= this.ask().finally(() => {
        this.asking = undefined;
      });
      await this.asking;
    }
    return this.found;
  }

  /** The names the CLI keeps back, for a launch: waits only when they were never learned. */
  async hidden(): Promise<string[] | undefined> {
    return this.found?.hidden ?? (await this.look())?.hidden;
  }

  private async ask(): Promise<void> {
    const bin = this.options.bin();
    if (!bin) return;
    const found = await cliServers(bin, this.options);
    this.askAt = Date.now() + (found?.hidden ? FRESH_MS : RETRY_MS);
    // Never what it printed: commands and addresses may hold credentials.
    if (!found?.hidden) this.options.logger?.warn("Claude Code did not list its MCP servers fully");
    this.found = found ?? this.found;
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
 * The setting that leaves servers of the CLI's own out: they are not started,
 * and nothing is written to its config. It holds for every server of that
 * name, so those the node itself gives the process are never in it.
 */
export function withoutServers(
  off: string[] | undefined,
  given: string[],
): { deniedMcpServers?: { serverName: string }[] } {
  const own = new Set(given.map((name) => name.toLowerCase()));
  const names = (off ?? []).filter((name) => !own.has(name.toLowerCase()));
  return names.length ? { deniedMcpServers: names.map((serverName) => ({ serverName })) } : {};
}

/**
 * How a process does without the servers switched off for it: by the setting
 * above, which also names what they hid. When the hidden ones are not known,
 * one could start in the place of a server switched off, so the process is to
 * load none of the CLI's own (`strict`).
 */
export async function leaveOut(
  off: string[] | undefined,
  given: string[],
  own: Pick<CliServers, "hidden"> | undefined,
): Promise<{ settings: ReturnType<typeof withoutServers>; strict: boolean }> {
  if (!off?.length) return { settings: {}, strict: false };
  const hidden = await own?.hidden();
  return {
    settings: withoutServers([...new Set([...off, ...(hidden ?? [])])], given),
    strict: !hidden,
  };
}
