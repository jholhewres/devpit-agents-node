import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** A stdio MCP server's command line as a profile writes it, secret references unresolved. */
export type StdioCommand = { argv: string[]; env: Record<string, string> };

/** A command is an absolute path or a bare name looked up on PATH, never relative to a folder. */
export function runnableCommand(cmd: string): boolean {
  return cmd.length > 0 && (cmd.startsWith("/") || !cmd.includes("/"));
}

const command = z.object({
  argv: z.array(z.string().max(4096)).min(1).max(65),
  env: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(4096))
    .default({}),
});
const stored = z.object({
  commands: z.array(command).max(256),
  /** Whether a profile may turn on the CLI's own MCP servers (drop --strict-mcp-config). */
  cliServers: z.boolean().default(false),
  /** Whether that was said, and is not only what the file has since something else was allowed. */
  cliServersChosen: z.boolean().optional(),
  /** Whether agents read the CLI's skills where its servers are on; nothing said, they wait. */
  cliSkills: z.boolean().optional(),
  /** http MCP origins a turn may use without a secret bound to them. */
  origins: z.array(z.string().max(2048)).max(256).default([]),
});

/** What was said of the CLI's own servers, and of its skills with them. */
export type CliServersChoice = "on" | "servers_only" | "on_before_skills" | "off" | "unchosen";

/** The same, as the cloud is told of the skills. */
export const skillsNow = (choice: CliServersChoice): "on" | "off" | "waiting" =>
  choice === "on" ? "on" : choice === "on_before_skills" ? "waiting" : "off";

/** An http(s) origin as `scheme://host[:port]`; undefined when the text is not one. */
export function httpOrigin(text: string): string | undefined {
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function same(a: StdioCommand, b: StdioCommand): boolean {
  const keys = Object.keys(a.env).sort();
  const other = Object.keys(b.env).sort();
  return (
    a.argv.length === b.argv.length &&
    a.argv.every((v, i) => v === b.argv[i]) &&
    keys.length === other.length &&
    keys.every((k, i) => k === other[i] && a.env[k] === b.env[k])
  );
}

/**
 * The stdio MCP server commands the operator allowed on this node (0600).
 * A profile from the cloud may name a stdio server, but the node runs it only
 * when its exact command, arguments and environment (secret references
 * unresolved) are here: the cloud alone never decides what runs (ADR-0003).
 */
export class McpCommands {
  constructor(private readonly path: string) {}

  /** Whether nothing was said of servers: there is no file, or it tells only of skills. */
  static untold(path: string): boolean {
    if (!existsSync(path)) return true;
    try {
      const { success, data } = stored.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (!success || data.cliSkills === undefined) return false;
      const { commands, origins, cliServers, cliServersChosen } = data;
      return !commands.length && !origins.length && !cliServers && !cliServersChosen;
    } catch {
      return false;
    }
  }

  private async read(): Promise<z.infer<typeof stored>> {
    const data = await readJson(this.path);
    if (data === undefined) return { commands: [], cliServers: false, origins: [] };
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid MCP commands file at ${this.path}`);
    return parsed.data;
  }

  private async write(value: z.infer<typeof stored>): Promise<void> {
    await writePrivateFile(this.path, `${JSON.stringify(value, null, 2)}\n`);
  }

  async list(): Promise<StdioCommand[]> {
    return (await this.read()).commands;
  }

  /** Whether the operator lets a profile load the CLI's own MCP servers on this node. */
  async cliServersAllowed(): Promise<boolean> {
    return (await this.read()).cliServers;
  }

  /**
   * The same, and whether a "no" was ever said: until it is, the operator may be asked.
   * `on_before_skills` is on since before it had the skills in it: the skills wait for their word.
   */
  async cliServersChoice(): Promise<CliServersChoice> {
    const { cliServers, cliServersChosen, cliSkills } = await this.read();
    if (cliServers)
      return cliSkills === undefined ? "on_before_skills" : cliSkills ? "on" : "servers_only";
    return cliServersChosen ? "off" : "unchosen";
  }

  async setCliServers(allowed: boolean): Promise<void> {
    const value = await this.read();
    await this.write({
      ...value,
      cliServers: allowed,
      cliServersChosen: true,
      cliSkills: value.cliSkills ?? true,
    });
  }

  /** Whether agents read the CLI's skills too; it turns no server on. */
  async setCliSkills(allowed: boolean): Promise<void> {
    await this.write({ ...(await this.read()), cliSkills: allowed });
  }

  async origins(): Promise<string[]> {
    return (await this.read()).origins;
  }

  async originAllowed(origin: string): Promise<boolean> {
    return (await this.read()).origins.includes(origin);
  }

  /** Allows an http MCP origin; false when the text is not an http(s) origin. */
  async allowOrigin(text: string): Promise<boolean> {
    const origin = httpOrigin(text);
    if (!origin) return false;
    const value = await this.read();
    if (!value.origins.includes(origin))
      await this.write({ ...value, origins: [...value.origins, origin] });
    return true;
  }

  async removeOrigin(text: string): Promise<boolean> {
    const origin = httpOrigin(text);
    const value = await this.read();
    if (!origin || !value.origins.includes(origin)) return false;
    await this.write({ ...value, origins: value.origins.filter((o) => o !== origin) });
    return true;
  }

  async allowed(candidate: StdioCommand): Promise<boolean> {
    return (await this.list()).some((c) => same(c, candidate));
  }

  async allow(candidate: StdioCommand): Promise<void> {
    const valid = command.parse(candidate);
    if (!runnableCommand(valid.argv[0] ?? "")) {
      throw new Error("A command is an absolute path or a name on PATH, never a relative path.");
    }
    if (valid.argv.some((v) => v.includes("${"))) {
      throw new Error("A command line holds no ${...}: secrets and variables go only in --env.");
    }
    const value = await this.read();
    if (value.commands.some((c) => same(c, valid))) return;
    await this.write({ ...value, commands: [...value.commands, valid] });
  }

  async remove(candidate: StdioCommand): Promise<boolean> {
    const value = await this.read();
    const rest = value.commands.filter((c) => !same(c, candidate));
    if (rest.length === value.commands.length) return false;
    await this.write({ ...value, commands: rest });
    return true;
  }
}

/**
 * Shown escaped: anything outside printable ASCII. Controls, bidi and
 * invisible marks, and lookalike letters (Cyrillic, Greek, fullwidth) would
 * otherwise read as a different command than the one approved.
 */
function unsafe(code: number): boolean {
  return code < 0x20 || code > 0x7e;
}

/** Shell-quotes an argument; unsafe characters are shown escaped, never raw. */
function quote(arg: string): string {
  if (/^[A-Za-z0-9@%+=:,./_-]+$/.test(arg)) return arg;
  if (![...arg].some((ch) => unsafe(ch.codePointAt(0) ?? 0)))
    return `'${arg.replace(/'/g, `'\\''`)}'`;
  let escaped = "";
  for (const ch of arg) {
    const code = ch.codePointAt(0) ?? 0;
    if (unsafe(code)) {
      // \x is a raw byte to the shell; \u and \U are the character itself.
      escaped +=
        code < 0x80
          ? `\\x${code.toString(16).padStart(2, "0")}`
          : code <= 0xffff
            ? `\\u${code.toString(16).padStart(4, "0")}`
            : `\\U${code.toString(16).padStart(8, "0")}`;
    } else if (ch === "\\" || ch === "'") {
      escaped += `\\${ch}`;
    } else {
      escaped += ch;
    }
  }
  return `$'${escaped}'`;
}

/** The `devpit-node mcp allow` arguments for a command, quoted so the operator can read and paste them. */
export function commandLine(cmd: StdioCommand): string {
  const env = Object.keys(cmd.env)
    .sort()
    .map((k) => `--env ${quote(`${k}=${cmd.env[k]}`)} `)
    .join("");
  return `${env}-- ${cmd.argv.map(quote).join(" ")}`;
}
