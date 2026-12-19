import { closeSync, lstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";

export const windows = process.platform === "win32";

/** A path in the one form the node keeps on Windows, with `/`; elsewhere as it is. */
export const slashed = (path: string) => (windows ? path.replaceAll("\\", "/") : path);

/** A path that may be another one to Windows or to Git Bash than it reads: never looked at. */
class NotPlain extends Error {
  constructor(path: string) {
    super(`Not a plain path on a drive: ${path}`);
  }
}

/** Windows opens a device by these, in any folder and with any extension. */
const DEVICE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])\s*(?:\.|$)/i;
/** A stream, a control character, or the range Git Bash keeps characters in that Windows takes in no name. */
const ODD = /[:\p{Cc}\uf000-\uf0ff]/u;
/** No file of Windows has one of these in its name. */
const IN_NO_NAME = /[<>"|?*]/g;

/** A name that opens what it says: no stream, no device, no end that Windows drops. */
const plainName = (name: string) => !ODD.test(name) && !/[. ]$/.test(name) && !DEVICE.test(name);

const namesOf = (rest: string) => rest.split(/[\\/]+/).filter((name) => name && name !== ".");

/**
 * A full path read without a look at the disk: `C:\a`, `C:/a` or, as Git Bash
 * writes it, `/c/a`. A network or device path, one that counts on the current
 * drive or folder and a name Windows opens as another all throw: only asking
 * the disk about some of them would send the account's login to a server.
 */
export function readPath(path: string, bash = true): { drive: string; names: string[] } {
  const found =
    /^([A-Za-z]):[\\/]/.exec(path) ?? (bash ? /^\/([A-Za-z])(?:\/|$)/.exec(path) : null);
  if (!found) throw new NotPlain(path);
  const names = namesOf(path.slice(found[0].length));
  if (!names.every((name) => name === ".." || plainName(name))) throw new NotPlain(path);
  return { drive: `${found[1]?.toUpperCase()}:/`, names };
}

/** A path from a folder, as `canonical` takes it; `/c/a` becomes `C:/a`, which Windows opens too. */
export function windowsFrom(cwd: string, path: string): string {
  const full = /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path) ? path : `${cwd}/${path}`;
  return full.replace(/^\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:`);
}

const under = (folder: string, name: string) =>
  folder.endsWith("/") ? folder + name : `${folder}/${name}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const above = (folder: string) => folder.slice(0, Math.max(3, folder.lastIndexOf("/")));

/** The name the disk gives what is there: long, in its own case, and on the drive it really is on. */
function settled(path: string): string {
  const { drive, names } = readPath(realpathSync.native(path), false);
  return drive + names.join("/");
}

const there = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Error(`Cannot resolve ${path}.`);
  }
};

/** A file the programs of Git Bash may follow as a link, where Windows sees a file. */
function bashLink(path: string, size: number): boolean {
  if (/\.lnk$/i.test(path)) return true;
  if (size < 8) return false;
  const file = openSync(path, "r");
  try {
    const start = Buffer.alloc(10);
    readSync(file, start, 0, 10, 0);
    const said = start.toString("latin1");
    return said === "!<symlink>" || said.startsWith("IntxLNK\x01");
  } finally {
    closeSync(file);
  }
}

/** Whether Git Bash would open another file for a name that is not there. */
const standsFor = (path: string) =>
  [".lnk", ".exe", ".exe.lnk"].some((end) => there(path + end) !== undefined);

/** The name Git Bash gives on disk to one Windows would not take. */
const mapped = (name: string) =>
  name.replace(IN_NO_NAME, (c) => String.fromCharCode(0xf000 + c.charCodeAt(0)));

/**
 * `canonical` on Windows: `C:/Users/ana/work`, as the disk spells it, every link
 * and junction followed one name at a time. Each place a link leads to is read
 * before it is looked at. `passed` is told each folder a name is looked up in,
 * and whether that name is a link.
 */
export function windowsCanonical(
  path: string,
  budget: { names: number },
  maxLinks: number,
  passed?: (folder: string, link: boolean) => void,
): string {
  const start = readPath(windowsFrom(process.cwd(), path));
  const pending = start.names;
  let real = start.drive;
  let missing = false;
  let links = 0;
  while (pending.length) {
    const name = pending.shift() as string;
    if (--budget.names < 0) throw new Error("The path is too long to resolve.");
    if (name === "..") {
      if (missing) throw new Error("A `..` after a missing folder cannot be resolved.");
      real = above(real);
      continue;
    }
    const next = under(real, name);
    if (missing) {
      real = next;
      continue;
    }
    const odd = name.search(IN_NO_NAME) >= 0;
    const found = there(odd ? under(real, mapped(name)) : next);
    if (found && odd) throw new NotPlain(path);
    // A junction to a volume by its number is told as a plain folder: it is known by where it leads.
    passed?.(
      real,
      !!found && (found.isSymbolicLink() || !same(settled(next), under(settled(real), name))),
    );
    if (!found) {
      if (!odd && standsFor(next)) throw new Error(`Cannot tell which file ${next} is.`);
      missing = true;
      real = under(settled(real), name);
      continue;
    }
    if (found.isSymbolicLink()) {
      if (++links > maxLinks) throw new Error("Too many symbolic links.");
      const target = readlinkSync(next);
      if (/^(?:[\\/]|[A-Za-z]:)/.test(target)) {
        const led = readPath(target, false);
        real = led.drive;
        pending.unshift(...led.names);
      } else {
        const names = namesOf(target);
        if (!names.every((one) => one === ".." || plainName(one))) throw new NotPlain(target);
        pending.unshift(...names);
      }
      continue;
    }
    if (found.isFile() && bashLink(next, found.size)) throw new NotPlain(path);
    real = next;
  }
  return missing ? real : settled(real);
}
