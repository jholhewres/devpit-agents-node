import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Makes sure a directory that holds private files is not writable by others:
 * one this account owns is tightened to 0700, any other is refused.
 */
async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await stat(dir);
  if ((info.mode & 0o022) === 0) return;
  if (process.getuid && info.uid !== process.getuid()) {
    throw new Error(
      `${dir} is writable by others and owned by another account; refusing to keep private files in it.`,
    );
  }
  await chmod(dir, 0o700);
}

/** Writes a file only its owner can read (0600), atomically, in a directory others cannot write. */
export async function writePrivateFile(path: string, data: string): Promise<void> {
  await privateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** Reads a JSON file; a parse error names the file only, never its text (it may hold a token). */
export async function readJson(path: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
}
