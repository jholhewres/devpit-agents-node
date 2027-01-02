import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { foldersOn } from "./canonical.ts";
import { exec } from "./exec.ts";
import { lockDown, makePrivate, type Others, othersMay } from "./windows/acl.ts";
import { windows } from "./windows/path.ts";

const MAX_LINKS = 40;

/**
 * Whether another account could change what a folder holds: it is owned by
 * someone other than this account or root, or writable by group or others
 * (as OpenSSH's StrictModes). A sticky folder such as /tmp is fine.
 */
async function openFolder(path: string, uid: number, own?: number): Promise<boolean> {
  const info = await stat(path);
  if (info.uid !== uid && info.uid !== 0) return true;
  if (info.mode & 0o1000) return false;
  return writableByOthers(path, info, own);
}

/** Writable by someone else; `own` is a group this account is alone in. */
async function writableByOthers(path: string, info: Stats, own?: number): Promise<boolean> {
  if ((info.mode & 0o022) === 0) return false;
  if (own === undefined || info.gid !== own || info.mode & 0o002) return true;
  // With an access list these bits are its mask: who may write is in the list, which `ls` marks.
  const listed = await exec(["ls", "-ld", "--", path], { timeoutMs: 5000 }).catch(() => undefined);
  return listed?.code !== 0 || listed.stdout[10] === "+";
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
  own?: number,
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
    if (await openFolder(current, uid, own)) {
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
      // Its owner could point it elsewhere once it has been checked.
      if (info.uid !== uid && info.uid !== 0)
        throw new Error(`${next} is a link another account made.`);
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

/** What other accounts may do to a file of Windows; undefined when there is none. */
async function othersAt(path: string): Promise<Others | undefined> {
  const found = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  return found ? othersMay(path) : undefined;
}

/**
 * On Windows, the real path of a folder or a file, once no folder on the way
 * can be changed by another account, nor the missing part be made by one.
 */
async function onlyOursOnTheWay(path: string): Promise<{ real: string; others?: Others }> {
  const { real, folders, linked } = foldersOn(path);
  const others = await othersAt(real);
  // The last one looked in is where a missing name would be made.
  const last = others ? undefined : folders.at(-1);
  for (const folder of folders) {
    const may = othersMay(folder);
    // A link where others may make one may be theirs, to lead elsewhere later.
    if (may.own || may.replace || (may.fill && (folder === last || linked.has(folder))))
      throw new Error(
        `${folder} can be changed by other accounts${linked.has(folder) ? " and holds a link" : ""}; refusing to use ${path}.`,
      );
  }
  return others ? { real, others } : { real };
}

async function windowsPrivateDir(dir: string): Promise<string> {
  const { real, others } = await onlyOursOnTheWay(dir);
  if (!others) {
    const made: string[] = [];
    for (let at = real; !(await othersAt(at)); at = dirname(at)) made.unshift(at);
    for (const folder of made)
      if (!makePrivate(folder) && (await othersAt(folder))?.any !== false)
        throw new Error(`Cannot make ${folder} for this account alone.`);
    return real;
  }
  if (!(await lstat(real)).isDirectory()) throw new Error(`${real} is not a folder`);
  if (others.own)
    throw new Error(`${dir} belongs to another account; refusing to keep private files in it.`);
  // Closing it now would not take back what others put there, nor what they put meanwhile.
  if (others.change)
    throw new Error(
      `${real} can be changed by other accounts; refusing to keep private files in it. Use a new folder inside your own user folder.`,
    );
  if (others.any) lockDown(real, true);
  return real;
}

/** `checkEntry` on Windows. */
async function windowsEntry(path: string): Promise<boolean> {
  const { real, others } = await onlyOursOnTheWay(path);
  if (others?.own || others?.change)
    throw new Error(`${real} can be changed by other accounts (see its permissions in Windows).`);
  return others !== undefined;
}

/**
 * Makes a folder ready for private files and answers its real path: every
 * folder on the way must be safe from other accounts, the folder itself must
 * be this account's, and it is tightened to 0700. Checks come before any change.
 */
export async function privateDir(dir: string): Promise<string> {
  if (windows) return windowsPrivateDir(dir);
  if (!process.getuid) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  const uid = process.getuid();
  const { real, missing } = await resolveSafely(dir, uid);
  if (missing.length > 0) {
    if (await openFolder(real, uid)) {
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
 * This account's own group, when nobody else is in it, as Debian and Ubuntu
 * give each user one: a file its group may write is then still this account's
 * alone. Undefined where the system's files do not say so.
 */
async function privateGroup(uid: number): Promise<number | undefined> {
  const rows = async (path: string) =>
    (await readFile(path, "utf8").catch(() => "")).split("\n").map((line) => line.split(":"));
  const users = await rows("/etc/passwd");
  const me = users.find((u) => Number(u[2]) === uid && u[2] !== "");
  const gid = me?.[3];
  if (!gid || users.some((u) => u[3] === gid && u !== me)) return undefined;
  const group = (await rows("/etc/group")).find((g) => g[2] === gid);
  const members = (group?.[3] ?? "").split(",").filter((m) => m && m !== me[0]);
  return group && members.length === 0 ? Number(gid) : undefined;
}

/**
 * What a profile may come to hold that names commands the CLI runs, or text it
 * follows: checked also while missing. A plugin's own files are not looked
 * into: there may be thousands of them.
 */
const PROFILE_ENTRIES = [
  "settings.json",
  "settings.local.json",
  ".claude.json",
  "CLAUDE.md",
  "plugins",
  "plugins/installed_plugins.json",
  "plugins/known_marketplaces.json",
];
/** Folders whose own entries are scripts it runs or text it follows; each entry is checked, not what is deeper. */
const PROFILE_FOLDERS = [
  "hooks",
  "skills",
  "commands",
  "agents",
  "rules",
  "output-styles",
  "shell-snapshots",
];

/**
 * Refuses a Claude Code profile another account could change: the CLI runs the
 * commands it names. The folder must be this account's, and it, everything
 * directly in it (the CLI also runs what it writes there itself, such as its
 * shell snapshots), the entries above and every folder on the way to them,
 * links followed, writable by this account alone. Answers whether it exists: the CLI makes a missing one, where
 * nobody else could. Nothing is changed.
 */
export async function ownProfile(dir: string): Promise<boolean> {
  if (windows) {
    if (!(await windowsEntry(dir))) return false;
    for (const name of new Set([...PROFILE_ENTRIES, ...(await readdir(dir))]))
      await windowsEntry(`${dir}/${name}`);
    for (const name of PROFILE_FOLDERS)
      for (const entry of await readdir(`${dir}/${name}`).catch(() => []))
        await windowsEntry(`${dir}/${name}/${entry}`);
    return true;
  }
  if (!process.getuid) return true;
  const uid = process.getuid();
  const own = await privateGroup(uid);
  const { real, missing } = await resolveSafely(dir, uid, own);
  if (missing.length > 0) {
    await onlyOursToFill(real, dir, uid, own);
    return false;
  }
  const info = await stat(real);
  if (info.uid !== uid) throw new Error(`${dir} belongs to another account.`);
  // Not `openFolder`: in a sticky folder others can still add files.
  if (await writableByOthers(real, info, own))
    throw new Error(`${dir} can be changed by other accounts (chmod go-w ${dir}).`);
  for (const name of new Set([...PROFILE_ENTRIES, ...(await readdir(real))]))
    await checkEntry(join(real, name), uid, own);
  for (const name of PROFILE_FOLDERS) {
    const folder = join(real, name);
    await checkEntry(folder, uid, own);
    for (const entry of await readdir(folder).catch(() => []))
      await checkEntry(join(folder, entry), uid, own);
  }
  return true;
}

/**
 * Refuses a file or folder another account could change, wherever its links lead; a missing one
 * is fine. `admins` is a group whose folders are taken as ours: who is in it may change all anyway.
 */
export async function ownEntry(path: string, admins?: number): Promise<void> {
  if (windows) {
    await windowsEntry(path);
    return;
  }
  if (!process.getuid) return;
  const uid = process.getuid();
  await checkEntry(path, uid, admins ?? (await privateGroup(uid)));
}

/**
 * Of real files and folders, those another account could change. Only each one is looked at,
 * not the way to it: the folder they are in must have passed `ownEntry`. One that is gone is none.
 */
export async function changeable(paths: Iterable<string>): Promise<Set<string>> {
  const out = new Set<string>();
  if (!process.getuid) return out;
  const uid = process.getuid();
  const own = await privateGroup(uid);
  const listed: string[] = [];
  for (const path of new Set(paths)) {
    const info = await lstat(path).catch(() => undefined);
    if (!info) continue;
    // The rights of a link say nothing; who reads the file is not to follow one.
    if (info.isSymbolicLink()) {
      if (info.uid !== uid && info.uid !== 0) out.add(path);
    } else if (openFile(info, uid)) {
      const ours = (info.uid === uid || info.uid === 0) && !(info.mode & 0o002);
      if (ours && own !== undefined && info.gid === own) listed.push(path);
      else out.add(path);
    }
  }
  // Whether any has an access list is asked of all at once; one by one only then.
  for (let at = 0; at < listed.length; at += 200) {
    const some = listed.slice(at, at + 200);
    const said = await exec(["ls", "-ld", "--", ...some], { timeoutMs: 5000 }).catch(
      () => undefined,
    );
    const lines = said?.stdout.trimEnd().split("\n") ?? [];
    if (said?.code === 0 && lines.length === some.length && lines.every((line) => line[10] !== "+"))
      continue;
    for (const path of some) {
      const info = await lstat(path).catch(() => undefined);
      if (info && (await writableByOthers(path, info, own))) out.add(path);
    }
  }
  return out;
}

/** Something is missing in `folder`: refused when another account could make it, a sticky folder too. */
async function onlyOursToFill(
  folder: string,
  path: string,
  uid: number,
  own: number | undefined,
): Promise<void> {
  const info = await stat(folder);
  if ((info.uid !== uid && info.uid !== 0) || (await writableByOthers(folder, info, own)))
    throw new Error(`${path} does not exist, and other accounts could make it in ${folder}.`);
}

async function checkEntry(path: string, uid: number, own: number | undefined): Promise<void> {
  let at = path;
  for (let links = 0; links <= MAX_LINKS; links++) {
    // Not `dirname`: the part before the name is walked as written, `..` and links included.
    const cut = at.replace(/\/+$/, "").lastIndexOf("/");
    const name = at.slice(cut + 1).replace(/\/+$/, "");
    const { real, missing } = await resolveSafely(at.slice(0, cut) || "/", uid, own);
    if (missing.length > 0) return onlyOursToFill(real, path, uid, own);
    // A name that only points at a folder already walked.
    if (name === ".." || name === ".") throw new Error(`${path} leads to ${at}, not to a file.`);
    if (await openFolder(real, uid, own))
      throw new Error(`${real}, which ${path} leads to, can be changed by other accounts.`);
    at = join(real, name);
    let info: Stats;
    try {
      info = await lstat(at);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return onlyOursToFill(real, path, uid, own);
      throw error;
    }
    if (info.isSymbolicLink()) {
      if (info.uid !== uid && info.uid !== 0)
        throw new Error(`${at} is a link another account made.`);
      const target = await readlink(at);
      at = isAbsolute(target) ? target : `${real}/${target}`;
      continue;
    }
    if ((info.uid !== uid && info.uid !== 0) || (await writableByOthers(at, info, own)))
      throw new Error(`${at} can be changed by other accounts (chmod go-w ${at}).`);
    return;
  }
  throw new Error(`${path} goes through too many links`);
}

/** Erases what a write cut by a crash left beside a file, while no other writes it. */
export async function sweepParts(path: string): Promise<void> {
  const start = `${basename(path)}.`;
  for (const name of await readdir(dirname(path)).catch(() => [] as string[]))
    if (name.startsWith(start) && name.endsWith(".tmp"))
      await rm(join(dirname(path), name), { force: true });
}

/**
 * Writes a file only its owner can read (0600), atomically, in a folder no
 * other account can change, through that folder's real path.
 */
export async function writePrivateFile(path: string, data: string): Promise<void> {
  const target = join(await privateDir(dirname(path)), basename(path));
  const tmp = `${target}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
  } catch (error) {
    // A full disk leaves the start of it, which may be a secret's.
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  // Windows replaces no file another program has open, as one that reads it does for a moment.
  for (let left = windows ? 40 : 0; ; left--)
    try {
      return await rename(tmp, target);
    } catch (error) {
      if (
        left &&
        ["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")
      ) {
        await Bun.sleep(50);
        continue;
      }
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
}

/** `readJson`'s checks of who may use the file, on Windows. */
async function closeToOthers(path: string, exposed?: (path: string) => void): Promise<void> {
  const { real, others } = await onlyOursOnTheWay(path);
  if (!others) throw new Error(`${path} is gone`);
  if (others.own || others.change)
    throw new Error(`${path} can be changed by other accounts; refusing to read it`);
  if (!exposed || !others.any) return;
  lockDown(real);
  exposed(path);
}

/**
 * Reads a JSON file of the node's own; one another account owns or can write
 * is refused. One that holds a secret (`exposed` is given) and that others can
 * read is first closed to them, which `exposed` is told. A parse error names
 * the file only, never its text (it may hold a token).
 */
export async function readJson(
  path: string,
  exposed?: (path: string) => void,
): Promise<unknown | undefined> {
  let text: string;
  try {
    // Windows opens no file with a mark against links, so the name is looked at first.
    if (windows && (await lstat(path)).isSymbolicLink())
      throw new Error(`${path} is a symbolic link; refusing to read it`);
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
      if (windows) await closeToOthers(path, exposed);
      if (exposed && process.getuid && info.mode & 0o077) {
        await handle.chmod(0o600).catch(() => {
          throw new Error(`${path} can be read by other accounts; refusing it (chmod 600 ${path})`);
        });
        exposed(path);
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
    throw new SyntaxError(`${path} is not valid JSON`);
  }
}

/** Lets this account delete what is in each real folder of `path`. A link is never followed. */
async function openUp(path: string): Promise<void> {
  const held = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await held.chmod(0o700);
  } finally {
    await held.close();
  }
  for (const entry of await readdir(path, { withFileTypes: true }))
    if (entry.isDirectory()) await openUp(join(path, entry.name)).catch(() => {});
}

/**
 * Deletes a file or a folder with all in it, also what a program made read-only
 * (a package cache does); a link goes, never what it leads to.
 */
export async function removeTree(path: string): Promise<void> {
  try {
    return await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (windows) throw error;
  }
  await openUp(path).catch(() => {});
  await rm(path, { recursive: true, force: true });
}
