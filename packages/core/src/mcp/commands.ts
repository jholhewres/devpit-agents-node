import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** A stdio MCP server's command line as a profile writes it, secret references unresolved. */
export type StdioCommand = { argv: string[]; env: Record<string, string> };

const command = z.object({
  argv: z.array(z.string().max(4096)).min(1).max(65),
  env: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(4096))
    .default({}),
});
const stored = z.object({ commands: z.array(command).max(256) });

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

  async list(): Promise<StdioCommand[]> {
    const data = await readJson(this.path);
    if (data === undefined) return [];
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid MCP commands file at ${this.path}`);
    return parsed.data.commands;
  }

  async allowed(candidate: StdioCommand): Promise<boolean> {
    return (await this.list()).some((c) => same(c, candidate));
  }

  async allow(candidate: StdioCommand): Promise<void> {
    const valid = command.parse(candidate);
    const all = await this.list();
    if (all.some((c) => same(c, valid))) return;
    all.push(valid);
    await writePrivateFile(this.path, `${JSON.stringify({ commands: all }, null, 2)}\n`);
  }

  async remove(candidate: StdioCommand): Promise<boolean> {
    const all = await this.list();
    const rest = all.filter((c) => !same(c, candidate));
    if (rest.length === all.length) return false;
    await writePrivateFile(this.path, `${JSON.stringify({ commands: rest }, null, 2)}\n`);
    return true;
  }
}

function quote(arg: string): string {
  return /^[A-Za-z0-9@%+=:,./_-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The `devpit-node mcp allow` arguments for a command, quoted so the operator can read and paste them. */
export function commandLine(cmd: StdioCommand): string {
  const env = Object.keys(cmd.env)
    .sort()
    .map((k) => `--env ${quote(`${k}=${cmd.env[k]}`)} `)
    .join("");
  return `${env}-- ${cmd.argv.map(quote).join(" ")}`;
}
