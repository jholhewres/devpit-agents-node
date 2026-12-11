import type { Stats } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Whether another account could replace what a directory holds: it is owned
 * by someone other than this account or root, or writable by others without
 * the sticky bit (a group-writable one is fine when the group is our own).
 */
function openToOthers(info: Stats, uid: number, gid: number): boolean {
  if (info.uid !== uid && info.uid !== 0) return true;
  if (info.mode & 0o1000) return false;
  if (info.mode & 0o002) return true;
  return (info.mode & 0o020) !== 0 && info.gid !== gid;
}

/**
 * Makes sure a directory that holds private files cannot be changed by others:
 * one this account owns is tightened to 0700, any other is refused, and so is
 * a home under a parent folder another account could swap.
 */
async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!process.getuid || !process.getgid) return;
  const uid = process.getuid();
  const gid = process.getgid();
  const info = await stat(dir);
  if (info.mode & 0o022) {
    if (info.uid !== uid) {
      throw new Error(
        `${dir} is writable by others and owned by another account; refusing to keep private files in it.`,
      );
    }
    await chmod(dir, 0o700);
  }
  for (let parent = dirname(dir); ; parent = dirname(parent)) {
    if (openToOthers(await stat(parent), uid, gid)) {
      throw new Error(
        `${parent} can be changed by other accounts; refusing to keep private files under it.`,
      );
    }
    if (dirname(parent) === parent) break;
  }
}

/** Writes a file only its owner can read (0600), atomically, in a directory others cannot write. */
export async function writePrivateFile(path: string, data: string): Promise<void> {
  await privateDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/**
 * Reads a JSON file of the node's own; one another account owns or can write
 * is refused. A parse error names the file only, never its text (it may hold a token).
 */
export async function readJson(path: string): Promise<unknown | undefined> {
  let text: string;
  try {
    const info = await stat(path);
    if (
      process.getuid &&
      ((info.uid !== process.getuid() && info.uid !== 0) || info.mode & 0o022)
    ) {
      throw new Error(`${path} can be changed by other accounts; refusing to read it`);
    }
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
