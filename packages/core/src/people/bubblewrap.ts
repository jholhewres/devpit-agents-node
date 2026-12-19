import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { tryCanonical, within } from "../canonical.ts";

/** What one process of a person sees of the computer, besides its system. */
export type View = {
  /** Where it starts. */
  cwd: string;
  /** Folders it may write, each at its own path. */
  write: string[];
  /** Files and folders it may only read. */
  read: string[];
  /** A folder that is its /tmp. */
  tmp: string;
  /** Paths that nothing shown may hold: the node's home and the operator's. */
  hidden: string[];
  /** This bubblewrap can keep another view from being made inside (0.8.0). */
  closed: boolean;
};

/** A folder cannot be shown without showing what must stay hidden. */
export class TooBroad extends Error {
  constructor(folder: string, program?: string) {
    super(
      program
        ? `${folder} holds programs this computer runs (${program}), so a team cannot work in it. Choose another folder.`
        : `${folder} holds the files of this computer's owner, so a team cannot work in it. Choose a folder inside it.`,
    );
  }
}

/** A folder, and which one it is whatever its path leads to later. */
export type Which = { path: string; is: string };

/**
 * Which folder is at `path` now. Refuses one reached by a link: the path was
 * judged with none, and another session may put one there since.
 */
export function whichFolder(path: string): Which {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (readlinkSync(`/proc/self/fd/${fd}`) !== path)
      throw new Error(`${path} is no longer the folder that was allowed`);
    const { dev, ino } = fstatSync(fd, { bigint: true });
    return { path, is: `${dev}:${ino}` };
  } finally {
    closeSync(fd);
  }
}

/** Where the system's programs are: the same for every account, and not the operator's. */
export const SYSTEM = ["/usr", "/etc", "/nix/store", "/home/linuxbrew/.linuxbrew"];
/** Where programs are put beside the files of services, which are not shown. */
const OPTIONAL = "/opt";
/** Links into /usr on most systems, folders of their own on others. */
const ROOTS = ["/bin", "/sbin", "/lib", "/lib64", "/lib32"];

/** The folders of programs on `path` that are outside the system's, with the libraries beside them. */
export function toolFolders(path: string): string[] {
  const found = new Set<string>();
  for (const entry of path.split(":")) {
    if (!isAbsolute(entry) || [...SYSTEM, ...ROOTS].some((root) => within(entry, root))) continue;
    const real = tryCanonical(entry);
    // A Windows disk, as WSL adds to the PATH, leads to programs that run outside.
    if (!real || !existsSync(real) || within(real, "/mnt")) continue;
    found.add(entry);
    found.add(real);
    const lib = join(dirname(real), "lib");
    if (real.endsWith("/bin") && existsSync(join(lib, "node_modules"))) found.add(lib);
  }
  // What the system's own programs lead to there, and nothing else of it.
  for (const name of listed("/usr/local/bin")) {
    const real = tryCanonical(join("/usr/local/bin", name));
    const top = real && within(real, OPTIONAL) ? real.split("/")[2] : undefined;
    if (top) found.add(join(OPTIONAL, top));
  }
  return [...found];
}

const listed = (dir: string) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * The command that runs what follows it in a view of its own: files, processes
 * and sockets it was not given are not there. The network is the computer's.
 */
export function bubblewrap(bin: string, view: View): string[] {
  // As a home that is itself on the PATH: the program asked for is shown by itself.
  const read = view.read.filter(
    (path) => !view.hidden.some((hidden) => within(hidden, tryCanonical(path) ?? path)),
  );
  for (const folder of view.write) {
    if (view.hidden.some((path) => within(path, folder))) throw new TooBroad(folder);
    // What one writes there, the node or another person would run or be shown.
    const program = read.find((path) => within(path, folder));
    if (program) throw new TooBroad(folder, program);
  }
  const args = [
    bin,
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    // Another view made inside could not show more, but the kernel has more to get wrong.
    ...(view.closed ? ["--disable-userns"] : []),
    "--cap-drop",
    "ALL",
    "--die-with-parent",
  ];
  for (const path of SYSTEM) if (existsSync(path)) args.push("--ro-bind", path, path);
  for (const path of ROOTS) {
    const is = lstatSync(path, { throwIfNoEntry: false });
    if (is?.isSymbolicLink()) args.push("--symlink", readlinkSync(path), path);
    else if (is) args.push("--ro-bind", path, path);
  }
  args.push("--proc", "/proc", "--dev", "/dev");
  // What is shown below /tmp needs a place there, and none is made in a folder that the
  // person can change: a link of theirs would be followed.
  if ([...read, ...view.write].some((path) => within(path, "/tmp"))) args.push("--tmpfs", "/tmp");
  else args.push("--bind", view.tmp, "/tmp");
  args.push("--dir", "/run", "--dir", "/var", "--symlink", "/tmp", "/var/tmp");
  // /etc/resolv.conf is often a link into /run, which is not shown.
  const names = tryCanonical("/etc/resolv.conf");
  if (names && !within(names, "/etc")) args.push("--ro-bind-try", names, names);
  for (const path of new Set(read)) args.push("--ro-bind", path, path);
  // Last, so that a project that holds a tool's folder may still be written.
  for (const path of new Set(view.write)) args.push("--bind", path, path);
  args.push("--remount-ro", "/", "--chdir", view.cwd, "--");
  return args;
}
