import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { tryCanonical, within } from "../canonical.ts";
import { SEAL_END } from "./guard.ts";
import { closedIn, newLooking, readableIn, rootsOf } from "./readable.ts";
import { become, type Opening, RIGHTS, seal, sealHolds } from "./seal.ts";

/** What the node writes for a session that only reads, beside its other files. */
export type SealPolicy = {
  /** The session's folder, resolved. */
  folder: string;
  /** The file that names the other folders it reads unasked, as its guard has them. */
  folders?: string;
  /** The folder its commands may write in, and no other. */
  own: string;
  /** Where Claude Code keeps its temporary files: read, and written only where it says to. */
  cli: string;
  /** What only a shell that is closed in is told. */
  nonce: string;
};

/** The system's programs and what they need to start. */
const SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/opt", "/nix/store"];
const SYSTEM_FILES = [
  ..."ld.so.cache ld.so.conf ld.so.conf.d passwd group nsswitch.conf localtime timezone".split(" "),
  ..."locale.conf locale.alias alternatives mime.types magic os-release inputrc".split(" "),
  // Node reads OpenSSL's settings as it starts, and stops when it may not; no key is in them.
  ..."ssl/openssl.cnf pki/tls/openssl.cnf".split(" "),
].map((name) => `/etc/${name}`);
const FACTS = ["cpuinfo", "meminfo", "stat", "version", "loadavg", "uptime", "filesystems"].map(
  (name) => `/proc/${name}`,
);
const DEVICES = ["/dev/null", "/dev/zero", "/dev/full"];
const RANDOM = ["/dev/random", "/dev/urandom"];

/** The variables a command keeps: any other may hold a token, as the node's own do. */
const RETURN_TO = "__CLAUDE_CC_RETURN_TO";
const KEPT =
  /^(?:__CLAUDE_CC_RETURN_TO|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z]+|TERM|TZ|PWD|COLUMNS|LINES)$/;

/** The end Claude Code gives each command: where the shell was left, told in a file of its own. */
const LEFT_IN = /pwd -P >\| ?'?(\/[^\s']*\/claude-[0-9a-z-]+-cwd)'?\s*$/;

const onlyFolders = (value: unknown) =>
  (Array.isArray(value) ? value : []).filter(
    (f): f is string => typeof f === "string" && isAbsolute(f) && f !== "/",
  );

function foldersIn(path: string | undefined): string[] {
  try {
    return path
      ? onlyFolders((JSON.parse(readFileSync(path, "utf8")) as { folders?: unknown }).folders)
      : [];
  } catch {
    return [];
  }
}

/** The file Claude Code reads the shell's folder from, made now so that only it is opened. */
function leftIn(command: string, cli: string): Opening[] {
  const path = LEFT_IN.exec(command)?.[1];
  if (!path || tryCanonical(dirname(path)) !== tryCanonical(cli)) return [];
  const { O_WRONLY, O_CREAT, O_NOFOLLOW } = constants;
  closeSync(openSync(path, O_WRONLY | O_CREAT | O_NOFOLLOW, 0o600));
  return [{ path, rights: RIGHTS.file }];
}

/** What was asked for, without what Claude Code and the guard put before it. */
function askedIn(line: string): string {
  const at = line.lastIndexOf(SEAL_END);
  return at < 0 ? line : line.slice(at + SEAL_END.length);
}

/** The folders Claude Code tells its agents to keep their temporary files in: `claude-<uid>/s/<id>/scratchpad`. */
function scratchpads(cli: string): string[] {
  const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  const below = (path: string) => {
    try {
      return readdirSync(path).map((name) => join(path, name));
    } catch {
      return [];
    }
  };
  return below(cli)
    .filter((path) => /\/claude-\d+$/.test(path) && isFolder(path))
    .map((path) => join(path, "s"))
    .filter(isFolder)
    .flatMap(below)
    .filter(isFolder)
    .map((path) => join(path, "scratchpad"))
    .filter(isFolder);
}

/** Told when a program is not there: the person's own are closed too. */
const NOT_FOUND = `() { echo "devpit Agents: $1 is not among this computer's system programs, the only ones this read-only session runs. Say so in your report if you needed it." >&2; return 127; }`;

/**
 * Becomes the shell Claude Code asked for, closed in: it reads the session's
 * folders but no file of a secret's name, writes in its own temporary folder
 * alone, and reaches no network, no socket and no other process. Only returns
 * by throwing, with nothing run.
 */
export function sealedShell(policyPath: string, args: string[]): never {
  const policy = JSON.parse(readFileSync(policyPath, "utf8")) as SealPolicy;
  const { folder, own, cli, nonce } = policy;
  // Started from `/`, for nothing of the folder to load; back there now.
  process.chdir(process.env.DEVPIT_SEALED_AT ?? folder);
  // Where Claude Code has the shell go first, when it does not start it there.
  const cwd = tryCanonical(process.env[RETURN_TO] ?? process.cwd()) ?? folder;
  const home = homedir();
  // One that is a link by now leads where nobody opened.
  const allowed = [folder, ...foldersIn(policy.folders)].filter((f) => tryCanonical(f) === f);
  const line = args.at(-1) ?? "";
  const command = askedIn(line);
  // What no name leads to, as a variable may have it: less is spent on it.
  const all = (led?: Set<string>) =>
    readableIn(allowed, { ...newLooking(), end: Date.now() + 400 }, led);
  const found = all();
  const named = readableIn(
    rootsOf(command, { cwd, folder, allowed, home }),
    newLooking(),
    found.away,
  );
  const rest = named.away.size > found.away.size ? all(named.away) : found;
  const open = [...new Set([...named.open, ...rest.open])];
  const whole = named.whole && rest.whole;
  mkdirSync(own, { recursive: true, mode: 0o700 });
  const told = leftIn(line, cli);
  const there = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const isFile = (path: string) => !lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
  seal([
    ...SYSTEM.filter(there).map((path) => ({ path, rights: RIGHTS.tree })),
    ...SYSTEM_FILES.filter(there).map((path) => ({
      path,
      rights: isFile(path) ? RIGHTS.read : RIGHTS.tree,
    })),
    ...[...FACTS, ...RANDOM].map((path) => ({ path, rights: RIGHTS.read })),
    ...DEVICES.map((path) => ({ path, rights: RIGHTS.file })),
    ...allowed.map((path) => ({ path, rights: RIGHTS.names, real: true })),
    ...open.map((path) => ({ path, rights: RIGHTS.read, real: true })),
    { path: cli, rights: RIGHTS.tree },
    ...[own, ...scratchpads(cli)].map((path) => ({ path, rights: RIGHTS.own })),
    ...told,
  ]);
  if (!sealHolds(dirname(policyPath), policyPath)) throw new Error("the seal does not hold");
  for (const path of closedIn(command, { cwd, home, open: [...allowed, own, cli, ...SYSTEM] }))
    process.stderr.write(
      `devpit Agents: ${path} is there, but closed to this read-only session. Ask for its folder with the devpit read_folders tool.\n`,
    );
  if (!whole)
    process.stderr.write(
      "devpit Agents: too much here to look through for secrets, so some files stay closed. Name the folder you need.\n",
    );
  become(["/bin/bash", "--noprofile", "--norc", ...args], {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (pair): pair is [string, string] => pair[1] !== undefined && KEPT.test(pair[0]),
      ),
    ),
    SHELL: "/bin/bash",
    PWD: process.cwd(),
    DEVPIT_SEALED: nonce,
    "BASH_FUNC_command_not_found_handle%%": NOT_FOUND,
    // A folder that stays closed would stop the search for a program at its first name there.
    PATH: [...new Set([...(process.env.PATH ?? "").split(":"), "/usr/bin", "/bin"])]
      .filter((dir) => SYSTEM.some((root) => within(dir, root)))
      .join(":"),
    XDG_CONFIG_HOME: join(own, ".config"),
    TMPDIR: own,
    PAGER: "cat",
    GIT_PAGER: "cat",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
}
