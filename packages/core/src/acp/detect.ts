import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { exec } from "../exec.ts";
import { writePrivateFile } from "../files.ts";
import type { CliPolicy } from "./closed-in.ts";
import type { AcpManifest } from "./manifest.ts";

type Env = Record<string, string | undefined>;

/** A CLI on this computer; `why` is what keeps agents from running on it. */
export type AcpFound = { path: string; version?: string; why?: "old" | "unsealed" | "no_key" };

/** One that did not run closed in may only have been slow: it is tried again after this. */
const AGAIN_MS = 10 * 60_000;

/** Its program: on PATH, or where its own installer puts it. */
export function acpProgram(
  { program, folders }: Pick<AcpManifest, "program" | "folders">,
  env: Env,
): string | undefined {
  const found = Bun.which(program, { PATH: env.PATH ?? "" });
  const { HOME } = env;
  if (found || !HOME) return found ?? undefined;
  return folders.map((folder) => join(HOME, folder, basename(program))).find(existsSync);
}

/** Whether agents may run on a CLI here, asked of the CLI itself once for each build of it. */
export class AcpCli {
  found: AcpFound | undefined;
  private tried: { of: string; at: number; version?: string; closes?: boolean } | undefined;

  constructor(
    readonly manifest: AcpManifest,
    private readonly options: {
      env: Env;
      /** Where a folder to try it in may be made. */
      runDir: string;
      /** `devpit-node closed-cli`. */
      closeIn: string[];
      secrets: () => Promise<string[]>;
    },
  ) {}

  /** Its program, when agents may run on it. */
  bin = (): string | undefined =>
    this.found && this.found.why === undefined ? this.found.path : undefined;

  async look(): Promise<AcpFound | undefined> {
    this.found = await this.see();
    return this.found;
  }

  private async see(): Promise<AcpFound | undefined> {
    const { manifest, options } = this;
    const path = acpProgram(manifest, options.env);
    if (!path) return undefined;
    const { mtimeMs, size } = statSync(path);
    const of = `${path} ${mtimeMs} ${size}`;
    if (this.tried?.of !== of || (!this.tried.closes && Date.now() - this.tried.at > AGAIN_MS))
      this.tried = { of, at: Date.now(), ...(await this.ask(path)) };
    const { version, closes } = this.tried;
    const found = { path, ...(version ? { version } : {}) };
    if (!version || Bun.semver.order(version, manifest.min) < 0) return { ...found, why: "old" };
    if (!closes) return { ...found, why: "unsealed" };
    const kept = await options.secrets().catch((): string[] => []);
    return kept.some(manifest.isKey) ? found : { ...found, why: "no_key" };
  }

  /** Its version, told by it closed in; outside only when it does not run so. */
  private async ask(program: string): Promise<{ version?: string; closes: boolean }> {
    const { env, runDir, closeIn } = this.options;
    const dir = join(runDir, `cli-${process.pid}-${randomBytes(4).toString("hex")}`);
    const version = async (command: string[], home?: string) => {
      const told = { PATH: env.PATH, ...(home ? { HOME: home } : {}) };
      const said = await exec([...command, "--version"], { env: told, timeoutMs: 15_000 });
      return said.code === 0 ? /\d+\.\d+\.\d+/.exec(said.stdout.slice(0, 200))?.[0] : undefined;
    };
    try {
      const own = join(dir, "own");
      await mkdir(own, { recursive: true, mode: 0o700 });
      const policy = join(dir, "closed.json");
      await writePrivateFile(policy, JSON.stringify({ own, program } satisfies CliPolicy));
      const closed = await version([...closeIn, policy]).catch(() => undefined);
      if (closed) return { version: closed, closes: true };
      const open = await version([program], own).catch(() => undefined);
      return { ...(open ? { version: open } : {}), closes: false };
    } catch {
      return { closes: false };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
