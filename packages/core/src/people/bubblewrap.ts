import { existsSync, lstatSync, readlinkSync } from "node:fs";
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
};

/** A folder cannot be shown without showing what must stay hidden. */
export class TooBroad extends Error {
  constructor(folder: string) {
    super(
      `${folder} holds the files of this computer's owner, so a team cannot work in it. Choose a folder inside it.`,
    );
  }
}

/** Where the system's programs are: the same for every account, and not the operator's. */
const SYSTEM = ["/usr", "/etc", "/opt", "/nix/store", "/home/linuxbrew/.linuxbrew"];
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
  return [...found];
}

/**
 * The command that runs what follows it in a view of its own: files, processes
 * and sockets it was not given are not there. The network is the computer's.
 */
export function bubblewrap(bin: string, view: View): string[] {
  for (const folder of view.write)
    if (view.hidden.some((path) => within(path, folder))) throw new TooBroad(folder);
  // As a home that is itself on the PATH: the program asked for is shown by itself.
  const read = view.read.filter(
    (path) => !view.hidden.some((hidden) => within(hidden, tryCanonical(path) ?? path)),
  );
  const args = [
    bin,
    "--unshare-user",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    // Another view made inside could not show more, but the kernel has more to get wrong.
    "--disable-userns",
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
