import { z } from "zod";
import { alone } from "./alone.ts";
import { readJson, sweepParts, writePrivateFile } from "./files.ts";

/** The person's own API key for Codex: no MCP server may be given it. */
export const CODEX_KEY = "CODEX_API_KEY";
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const entry = z.object({
  value: z.string().max(16_384),
  origins: z.array(z.string().max(2048)).max(32),
});
const stored = z.record(
  z.string().regex(SECRET_NAME),
  z.union([
    z
      .string()
      .max(16_384)
      .transform((value) => ({ value, origins: [] })),
    entry,
  ]),
);
type Entry = z.infer<typeof entry>;

/** The origin (`https://host:port`) of an http(s) URL, or undefined. */
export function originOf(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) return undefined;
  return parsed.origin;
}

/**
 * Local secrets (0600) that MCP profiles reference as ${secret:NAME}; never
 * synced. Each secret lists the origins an http MCP server may receive it at;
 * a stdio server gets it only through the env of a command the operator approved.
 */
export class SecretStore {
  /** `exposed` is told when other accounts could read the file until now. */
  constructor(
    private readonly path: string,
    private readonly exposed: (path: string) => void = () => {},
  ) {}

  private async read(): Promise<Record<string, Entry>> {
    const data = await readJson(this.path, this.exposed);
    if (data === undefined) return {};
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid secrets file at ${this.path}`);
    return parsed.data;
  }

  private async write(all: Record<string, Entry>): Promise<void> {
    // Never write a file read() would refuse: that would lock out `secrets rm`.
    for (const [name, value] of Object.entries(all)) {
      if (!entry.safeParse(value).success) {
        throw new Error(
          `The secret ${name} is too large: at most 16384 characters and 32 origins.`,
        );
      }
    }
    await writePrivateFile(this.path, `${JSON.stringify(all, null, 2)}\n`);
  }

  async names(): Promise<string[]> {
    return Object.keys(await this.read()).sort();
  }

  /** Every value, to hide them in text that leaves the computer. */
  async values(): Promise<string[]> {
    return Object.values(await this.read()).map((held) => held.value);
  }

  async get(name: string): Promise<string | undefined> {
    if (!SECRET_NAME.test(name)) return undefined;
    const all = await this.read();
    return Object.hasOwn(all, name) ? all[name]?.value : undefined;
  }

  /** The origins an http MCP server may receive this secret at. */
  async origins(name: string): Promise<string[]> {
    const all = await this.read();
    return Object.hasOwn(all, name) ? (all[name]?.origins ?? []) : [];
  }

  /** Sets a secret's value, keeping its origins and adding `origins`. */
  async set(name: string, value: string, origins: string[] = []): Promise<void> {
    if (!SECRET_NAME.test(name))
      throw new Error("A secret name is A-Z, 0-9 and _, starting with a letter.");
    await alone(this.path, async () => {
      const all = await this.read();
      const previous = Object.hasOwn(all, name) ? (all[name]?.origins ?? []) : [];
      all[name] = { value, origins: [...new Set([...previous, ...origins.map(normalOrigin)])] };
      await this.write(all);
    });
  }

  /** Lets an http MCP server at `origin` receive the secret. */
  async allow(name: string, origin: string): Promise<boolean> {
    return alone(this.path, async () => {
      const all = await this.read();
      const current = Object.hasOwn(all, name) ? all[name] : undefined;
      if (!current) return false;
      current.origins = [...new Set([...current.origins, normalOrigin(origin)])];
      await this.write(all);
      return true;
    });
  }

  /** Erases what a crash left of a write. */
  tidy(): Promise<void> {
    return alone(this.path, () => sweepParts(this.path));
  }

  async remove(name: string): Promise<boolean> {
    return alone(this.path, async () => {
      const all = await this.read();
      if (!Object.hasOwn(all, name)) return false;
      delete all[name];
      await this.write(all);
      return true;
    });
  }
}

function normalOrigin(origin: string): string {
  const normal = originOf(origin);
  if (!normal) throw new Error(`Not an http(s) origin: ${origin}`);
  return normal;
}
