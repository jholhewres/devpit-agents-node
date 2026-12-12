import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readlink, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

const MAX_LINKS = 40;

/**
 * Whether another account could change what a folder holds: it is owned by
 * someone other than this account or root, or writable by group or others
 * (as OpenSSH's StrictModes). A sticky folder such as /tmp is fine.
 */
function openFolder(info: Stats, uid: number): boolean {
  if (info.uid !== uid && info.uid !== 0) return true;
  if (info.mode & 0o1000) return false;
  return (info.mode & 0o022) !== 0;
}

/** Whether another account could change a file: not ours or root's, or writable by group or others. */
function openFile(info: Stats, uid: number): boolean {
  return (info.uid !== uid && info.uid !== 0) || (info.mode & 0o022) !== 0;
}

/**
 * Walks a folder path one name at a time, following each link as the system
 * would, and refuses it when a folder passed through could be changed by
 * another account. Answers the real path of the part that exists and the
 * names still to make. Nothing is created or changed on the way.
 */
async function resolveSafely(
  path: string,
  uid: number,
): Promise<{ real: string; missing: string[] }> {
  const queue = (isAbsolute(path) ? path : `${process.cwd()}/${path}`).split("/");
  let current = "/";
  let links = 0;
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      current = dirname(current);
      continue;
    }
    if (openFolder(await stat(current), uid)) {
      throw new Error(
        `${current} can be changed by other accounts; refusing to keep private files under it.`,
      );
    }
    const next = join(current, name);
    let info: Stats;
    try {
      info = await lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const missing = [name, ...queue].filter((n) => n !== "" && n !== ".");
      if (missing.includes(".."))
        throw new Error(`${path} climbs out of a folder that does not exist`);
      return { real: current, missing };
    }
    if (info.isSymbolicLink()) {
      if (++links > MAX_LINKS) throw new Error(`${path} goes through too many links`);
      const target = await readlink(next);
      queue.unshift(...target.split("/"));
      if (isAbsolute(target)) current = "/";
      continue;
    }
    if (!info.isDirectory()) throw new Error(`${next} is not a folder`);
    current = next;
  }
  return { real: current, missing: [] };
}

/**
 * Makes a folder ready for private files and answers its real path: every
 * folder on the way must be safe from other accounts, the folder itself must
 * be this account's, and it is tightened to 0700. Checks come before any change.
 */
export async function privateDir(dir: string): Promise<string> {
  if (!process.getuid) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const uid = process.getuid();
  const { real, missing } = await resolveSafely(dir, uid);
  if (missing.length > 0) {
    if (openFolder(await stat(real), uid)) {
      throw new Error(
        `${real} can be changed by other accounts; refusing to keep private files under it.`,
      );
    }
    const made = join(real, ...missing);
    await mkdir(made, { recursive: true, mode: 0o700 });
    return made;
  }
  const info = await stat(real);
  if (info.uid !== uid) {
    throw new Error(`${dir} belongs to another account; refusing to keep private files in it.`);
  }
  if (info.mode & 0o077) await chmod(real, 0o700);
  return real;
}

/**
 * Refuses a folder another account could change, or put files in: it must
 * exist, be this account's and be writable by it alone, as every folder on the
 * way. For one whose files this account runs; nothing is changed.
 */
export async function ownFolder(dir: string): Promise<void> {
  if (!process.getuid) return;
  const uid = process.getuid();
  const { real, missing } = await resolveSafely(dir, uid);
  if (missing.length > 0) throw new Error(`${dir} does not exist.`);
  const info = await stat(real);
  if (info.uid !== uid) throw new Error(`${dir} belongs to another account.`);
  if (info.mode & 0o022)
    throw new Error(`${dir} can be changed by other accounts (chmod go-w ${dir}).`);
}

/**
 * Writes a file only its owner can read (0600), atomically, in a folder no
 * other account can change, through that folder's real path.
 */
export async function writePrivateFile(path: string, data: string): Promise<void> {
  const target = join(await privateDir(dirname(path)), basename(path));
  const tmp = `${target}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  await rename(tmp, target);
}

/**
 * Reads a JSON file of the node's own; one another account owns or can write
 * is refused. A parse error names the file only, never its text (it may hold a token).
 */
export async function readJson(path: string): Promise<unknown | undefined> {
  let text: string;
  try {
    // One open, no symlink: the file checked is the file read.
    // Non-blocking, so a FIFO planted in the home cannot hang the open.
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error(`${path} is not a regular file; refusing to read it`);
      if (process.getuid && openFile(info, process.getuid())) {
        throw new Error(
          `${path} can be changed by other accounts; refusing to read it (chmod 600 ${path})`,
        );
      }
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new Error(`${path} is a symbolic link; refusing to read it`);
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
}
