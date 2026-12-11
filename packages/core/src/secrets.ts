import { z } from "zod";
import { readJson, writePrivateFile } from "./files.ts";

export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const stored = z.record(z.string().regex(SECRET_NAME), z.string().max(16_384));

/** Local secrets (0600) that MCP profiles reference as ${secret:NAME}; never synced. */
export class SecretStore {
  constructor(private readonly path: string) {}

  private async read(): Promise<Record<string, string>> {
    const data = await readJson(this.path);
    if (data === undefined) return {};
    const parsed = stored.safeParse(data);
    if (!parsed.success) throw new Error(`Invalid secrets file at ${this.path}`);
    return parsed.data;
  }

  async names(): Promise<string[]> {
    return Object.keys(await this.read()).sort();
  }

  async get(name: string): Promise<string | undefined> {
    if (!SECRET_NAME.test(name)) return undefined;
    const all = await this.read();
    return Object.hasOwn(all, name) ? all[name] : undefined;
  }

  async set(name: string, value: string): Promise<void> {
    if (!SECRET_NAME.test(name))
      throw new Error("A secret name is A-Z, 0-9 and _, starting with a letter.");
    const all = await this.read();
    all[name] = value;
    await writePrivateFile(this.path, `${JSON.stringify(all, null, 2)}\n`);
  }

  async remove(name: string): Promise<boolean> {
    const all = await this.read();
    if (!Object.hasOwn(all, name)) return false;
    delete all[name];
    await writePrivateFile(this.path, `${JSON.stringify(all, null, 2)}\n`);
    return true;
  }
}
