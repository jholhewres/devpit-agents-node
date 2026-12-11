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
});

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

  private async read(): Promise<z.infer<typeof stored>> {
    const data = await readJson(this.path);
    if (data === undefined) return { commands: [], cliServers: false };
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

  async setCliServers(allowed: boolean): Promise<void> {
    const value = await this.read();
    await this.write({ ...value, cliServers: allowed });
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
 * Characters a terminal acts on or hides: controls, format and bidi marks,
 * line and paragraph separators, and every default-ignorable character
 * (zero-width marks, variation selectors, fillers, tags).
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** Unsafe, or a space other than the plain one (no-break, wide, ideographic...). */
function unsafe(code: number): boolean {
  return code !== 0x20 && UNSAFE.test(String.fromCodePoint(code));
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
