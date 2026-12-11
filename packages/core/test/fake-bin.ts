import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Writes an executable shell script named `name` into `dir`. */
export async function fakeBin(dir: string, name: string, script: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
  return path;
}
