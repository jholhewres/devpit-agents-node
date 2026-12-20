import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { canonical } from "../canonical.ts";
import { exec, shellQuote } from "../exec.ts";
import { writePrivateFile } from "../files.ts";
import type { Seal } from "./guard.ts";
import type { SealPolicy } from "./sealed-shell.ts";

/** Where a session keeps its temporary files: Claude Code's own, and its commands'. */
export const tempOf = (dir: string) => join(dir, "tmp");
export const cliTempOf = (dir: string) => join(dir, "tmp", "cli");

/**
 * Makes the shell that closes a session's commands in, and runs it once: it must
 * give its word back, read nothing of the node's and write nothing beside it.
 * Nothing when it does not, or when this system cannot.
 */
export async function prepareSeal(
  at: { dir: string; folder: string; folders?: string },
  /** `devpit-node sealed-shell`. */
  command: string[] | undefined,
  env: Record<string, string | undefined>,
): Promise<Seal | undefined> {
  if (!command?.length || process.platform !== "linux" || !existsSync("/bin/bash"))
    return undefined;
  // As the kernel knows it: what is opened inside is held against real paths.
  const dir = canonical(at.dir);
  const own = join(dir, "seal");
  const [shell, policy, out] = [join(own, "bash"), join(own, "seal.json"), join(own, "out")];
  const nonce = randomBytes(16).toString("hex");
  const temp = { own: join(tempOf(dir), "own"), cli: cliTempOf(dir) };
  for (const path of [own, temp.own, temp.cli]) await mkdir(path, { recursive: true, mode: 0o700 });
  await writePrivateFile(
    policy,
    JSON.stringify({
      folder: canonical(at.folder),
      ...(at.folders ? { folders: at.folders } : {}),
      ...temp,
      nonce,
    } satisfies SealPolicy),
  );
  // From `/`, never the repository: a runtime there could load the repository's files.
  await writePrivateFile(
    shell,
    `#!/bin/sh\nDEVPIT_SEALED_AT=$(pwd -P) && export DEVPIT_SEALED_AT && cd / && exec ${[...command, policy].map(shellQuote).join(" ")} "$@"\n`,
  );
  await chmod(shell, 0o700);
  const tried = [
    `printf %s "$DEVPIT_SEALED"`,
    `cat ${shellQuote(policy)}`,
    `echo out > ${shellQuote(out)}`,
    `echo in > "$TMPDIR/in" && cat "$TMPDIR/in"`,
  ].join("; ");
  const ran = await exec([shell, "-c", tried], {
    cwd: at.folder,
    timeoutMs: 20_000,
    env: Object.fromEntries(
      Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
  }).catch(() => undefined);
  return ran?.stdout === `${nonce}in\n` && ran.code === 0 && !existsSync(out)
    ? { shell, nonce }
    : undefined;
}

/** Whether this computer closes a command in, found by doing it in a folder of its own. */
export async function trySeal(
  under: string,
  command: string[],
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const dir = join(under, `seal-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    const folder = join(dir, "folder");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    return (await prepareSeal({ dir, folder: canonical(folder) }, command, env)) !== undefined;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
