import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * Closes this process, and all it starts, in by the kernel's own means, with no
 * root: Landlock for files, signals and other processes; a system call filter
 * for the network, sockets of any kind and what Landlock does not cover.
 * Nothing opens it again.
 */

const CREATE_RULESET = 444;
const ADD_RULE = 445;
const RESTRICT_SELF = 446;
const CLOSE_RANGE = 436;
const ASK_VERSION = 1n;
const PATH_BENEATH = 1n;
const PR_SET_SECCOMP = 22;
const PR_SET_NO_NEW_PRIVS = 38;
const SECCOMP_FILTER = 2n;
const O_PATH = 0o10000000;
const O_CLOEXEC = 0o2000000;

/** The first Landlock that keeps a process from signalling others (Linux 6.12). */
const SEALS_FROM = 6;

/** What Landlock may be asked about files, as its header numbers it. */
const EXECUTE = 1n << 0n;
const WRITE_FILE = 1n << 1n;
const READ_FILE = 1n << 2n;
const READ_DIR = 1n << 3n;
const TRUNCATE = 1n << 14n;
const ALL_FILES = (1n << 16n) - 1n;
/**
 * Devices, sockets and a device's controls are in no folder it may write. Nor
 * links: whoever reads that folder from outside would be led where it is closed.
 */
const IN_OWN_FOLDER =
  ALL_FILES & ~((1n << 6n) | (1n << 9n) | (1n << 11n) | (1n << 12n) | (1n << 15n));
const ALL_TCP = 3n;
/** IPv4, IPv6 and what tells a program its addresses; never a socket of this computer's files. */
const NETWORK = [2, 10, 16];

/** `chmod` in each of its forms. */
const MODES = { x64: [90, 91, 268, 452], arm64: [52, 53, 452] };
/** `inotify` opens, as a runtime that may not have it waits for ever, and watches nothing: a watch tells the names in a closed folder. */
const WATCH = { x64: { open: [253, 294], add: 254 }, arm64: { open: [26], add: 27 } };

/**
 * `network`: for a program that works for an agent and not for a command of its. It may reach
 * the network, by TCP and UDP alone, and is told that it changed a file's mode, which it did not.
 */
export type SealOptions = { network?: boolean };
const ALL_SCOPES = 3n;

/** What a path is opened for: a file takes no right of a folder. */
export const RIGHTS = {
  /** A file, or every file below a folder: read, or run. */
  read: READ_FILE | EXECUTE,
  /** The names below a folder. */
  names: READ_DIR,
  /** A folder, its names and its files. */
  tree: READ_FILE | EXECUTE | READ_DIR,
  /** A file that is there, read and written. */
  file: READ_FILE | WRITE_FILE | TRUNCATE,
  /** A folder of its own, to do anything in. */
  own: IN_OWN_FOLDER,
} as const;
/** `real`: a path with no link in it, and opened as nothing when one was put there since. */
export type Opening = { path: string; rights: bigint; real?: boolean };

/**
 * System calls refused, by their numbers on each processor: those that reach
 * another process or the network by a way Landlock does not close, and those
 * that change a file with no right to write it.
 */
const REFUSED = {
  x64: [
    ...[41, 42], // socket, connect
    ...[29, 30, 31, 64, 65, 66, 67, 68, 69, 70, 71, 220], // System V memory, semaphores, queues
    ...[240, 241, 242, 243, 244, 245], // POSIX queues
    ...[90, 91, 268, 452, 92, 93, 94, 260], // chmod, chown
    ...[132, 235, 261, 280], // file times
    ...[188, 189, 190, 197, 198, 199], // extended attributes
    ...[101, 310, 311, 438], // ptrace, another's memory and descriptors
    ...[248, 249, 250], // keyrings
    ...[141, 142, 144, 203, 251, 314], // priorities
    ...[272, 308, 155, 161, 165, 166], // namespaces and mounts
    ...[298, 300, 321, 323, 425, 426, 427], // perf, fanotify, bpf, userfaultfd, io_uring
    ...[253, 254, 294, 73], // inotify, which tells the names in a closed folder; flock
  ],
  arm64: [
    ...[198, 203],
    ...[186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 197],
    ...[180, 181, 182, 183, 184, 185],
    ...[52, 53, 452, 54, 55],
    ...[88],
    ...[5, 6, 7, 14, 15, 16],
    ...[117, 270, 271, 438],
    ...[217, 218, 219],
    ...[140, 118, 119, 122, 30, 274],
    ...[97, 268, 41, 51, 40, 39],
    ...[241, 262, 280, 282, 425, 426, 427],
    ...[26, 27, 32],
  ],
} as const;
const MACHINE = {
  x64: {
    audit: 0xc000003e,
    ioctl: 16,
    socketpair: 53,
    prlimit: 302,
    open: 257,
    kill: 62,
    clone: 56,
    fcntl: 72,
  },
  arm64: {
    audit: 0xc00000b7,
    ioctl: 29,
    socketpair: 199,
    prlimit: 261,
    open: 56,
    kill: 129,
    clone: 220,
    fcntl: 25,
  },
} as const;
/** The last one known here (Linux 6.10): a later one may do what the others are refused for. */
const LAST_CALL = 462;
/** What a terminal or a pipe is asked, and closing on exec; a disk's own controls are not here. */
const CONTROLS = [
  0x5401, 0x5402, 0x5403, 0x5404, 0x540f, 0x5410, 0x5413, 0x541b, 0x5421, 0x5450, 0x5451,
  0x802c542a,
];

const OPENAT2 = 437;
/** `RESOLVE_NO_SYMLINKS` */
const NO_LINKS = 4n;
/** Its flags are in memory, where a filter cannot look: programs then use the older one. */
const CLONE3 = 435;
/** Every `CLONE_NEW*` of the older one: a namespace of its own. */
const NAMESPACES = 0x7e020000;
/** `F_SETLEASE` and `F_NOTIFY`: they hold back, or watch, what others do with a file. */
const HOLDS = [1024, 1026];

const EPERM = 1;
const ENOTTY = 25;
/** No watch is left: what a program that asks for one is ready to hear. */
const ENOSPC = 28;
const ENOSYS = 38;
const ALLOW = 0x7fff0000;
const fail = (errno: number) => 0x00050000 | errno;
const KILL = 0x80000000;

type Step = [code: number, jt: number, jf: number, k: number];
const LOAD = 0x20;
const AND = 0x54;
const RETURN = 0x06;
const EQUAL = 0x15;
const ABOVE = 0x25;
const ANY = 0x45;
const load = (at: number): Step => [LOAD, 0, 0, at];
const back = (value: number): Step => [RETURN, 0, 0, value];
/** Where an argument's lower half is; both processors put it first. */
const argument = (n: number) => 16 + 8 * n;

/** The filter, as the kernel's own small program: each test returns at once or goes on to the next. */
export function filterSteps(arch: "x64" | "arm64", { network }: SealOptions = {}): Step[] {
  const is = MACHINE[arch];
  const [socket, connect] = REFUSED[arch];
  const own: number[] = [socket, connect, ...MODES[arch], ...WATCH[arch].open, WATCH[arch].add];
  const refused = REFUSED[arch].filter((nr) => !network || !own.includes(nr));
  return [
    load(4),
    [EQUAL, 1, 0, is.audit],
    back(KILL),
    load(0),
    // The other numbering of the same processor (x32) is past it too.
    [ABOVE, 0, 1, LAST_CALL],
    back(fail(ENOSYS)),
    ...refused.flatMap((nr): Step[] => [[EQUAL, 0, 1, nr], back(fail(EPERM))]),
    ...(network
      ? ([
          ...MODES[arch].flatMap((nr): Step[] => [[EQUAL, 0, 1, nr], back(fail(0))]),
          [EQUAL, 0, 1, WATCH[arch].add],
          back(fail(ENOSPC)),
          [EQUAL, 0, 3 + NETWORK.length, socket],
          load(argument(0)),
          ...NETWORK.map((family, i): Step => [EQUAL, NETWORK.length - i, 0, family]),
          back(fail(EPERM)),
          back(ALLOW),
        ] as Step[])
      : []),
    [EQUAL, 0, 1, CLONE3],
    back(fail(ENOSYS)),
    [EQUAL, 0, 4, is.clone],
    load(argument(0)),
    [ANY, 0, 1, NAMESPACES],
    back(fail(EPERM)),
    back(ALLOW),
    [EQUAL, 0, 2 + 2 * HOLDS.length, is.fcntl],
    load(argument(1)),
    ...HOLDS.flatMap((k): Step[] => [[EQUAL, 0, 1, k], back(fail(EPERM))]),
    back(ALLOW),
    // A pair of sockets talks to itself, except a datagram one, which may be sent anywhere.
    [EQUAL, 0, 6, is.socketpair],
    load(argument(1)),
    [AND, 0, 0, 0xf],
    [EQUAL, 1, 0, 1],
    [EQUAL, 0, 1, 5],
    back(ALLOW),
    back(fail(EPERM)),
    // Its own limits only.
    [EQUAL, 0, 4, is.prlimit],
    load(argument(0)),
    [EQUAL, 0, 1, 0],
    back(ALLOW),
    back(fail(EPERM)),
    [EQUAL, 0, 2 + 2 * CONTROLS.length, is.ioctl],
    load(argument(1)),
    ...CONTROLS.flatMap((k): Step[] => [[EQUAL, 0, 1, k], back(ALLOW)]),
    back(fail(ENOTTY)),
    back(ALLOW),
  ];
}

const SYMBOLS = {
  syscall: {
    args: [
      FFIType.i64,
      FFIType.u64,
      FFIType.u64,
      FFIType.u64,
      FFIType.u64,
      FFIType.u64,
      FFIType.u64,
    ],
    returns: FFIType.i64,
  },
  prctl: {
    args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
    returns: FFIType.i32,
  },
  open: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  execve: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
} as const;

function libc() {
  const musl = `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`;
  let why: unknown;
  for (const name of ["libc.so.6", musl])
    try {
      return dlopen(name, SYMBOLS).symbols;
    } catch (error) {
      why = error;
    }
  throw why;
}
type Libc = ReturnType<typeof libc>;

const call = (c: Libc, nr: number, ...args: (bigint | number)[]): number => {
  const [a = 0, b = 0, d = 0, e = 0, f = 0, g = 0] = args.map(BigInt);
  return Number(
    c.syscall(nr, a as never, b as never, d as never, e as never, f as never, g as never),
  );
};
const at = (bytes: Uint8Array | BigUint64Array) => BigInt(ptr(bytes));
const text = (value: string) => Buffer.from(`${value}\0`);

const machine = () =>
  process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64")
    ? process.arch
    : undefined;

/** Whether this kernel has all that `seal` asks of it; that it holds is proven by doing it. */
export function canSeal(): boolean {
  try {
    return machine() !== undefined && call(libc(), CREATE_RULESET, 0, 0, ASK_VERSION) >= SEALS_FROM;
  } catch {
    return false;
  }
}

/** Closes this thread in, leaving only `open`. Throws when any of it did not take. */
export function seal(open: Iterable<Opening>, options: SealOptions = {}): void {
  const arch = machine();
  if (!arch) throw new Error("no seal on this system");
  const c = libc();
  if (call(c, CREATE_RULESET, 0, 0, ASK_VERSION) < SEALS_FROM)
    throw new Error("the kernel is too old");
  const handled = new BigUint64Array([ALL_FILES, options.network ? 0n : ALL_TCP, ALL_SCOPES]);
  const rules = call(c, CREATE_RULESET, at(handled), handled.byteLength, 0);
  if (rules < 0) throw new Error("the kernel refused the rules");
  const rule = Buffer.alloc(12);
  const how = new BigUint64Array([BigInt(O_PATH | O_CLOEXEC), 0n, NO_LINKS]);
  for (const { path, rights, real } of open) {
    const name = text(path);
    const fd = real
      ? call(c, OPENAT2, 0, at(name), at(how), how.byteLength)
      : c.open(ptr(name), O_PATH | O_CLOEXEC, 0);
    // Gone meanwhile: it stays closed.
    if (fd < 0) continue;
    rule.writeBigUInt64LE(rights, 0);
    rule.writeInt32LE(fd, 8);
    const taken = call(c, ADD_RULE, rules, PATH_BENEATH, at(rule), 0);
    c.close(fd);
    if (taken !== 0 && rights === RIGHTS.own) throw new Error("its own folder was not opened");
  }
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0) throw new Error("privileges stay open");
  if (call(c, RESTRICT_SELF, rules, 0) !== 0) throw new Error("the rules were not taken");
  const steps = filterSteps(arch, options);
  const program = Buffer.alloc(steps.length * 8);
  for (const [i, [code, jt, jf, k]] of steps.entries()) {
    program.writeUInt16LE(code, i * 8);
    program.writeUInt8(jt, i * 8 + 2);
    program.writeUInt8(jf, i * 8 + 3);
    program.writeUInt32LE(k >>> 0, i * 8 + 4);
  }
  const given = Buffer.alloc(16);
  given.writeUInt16LE(steps.length, 0);
  given.writeBigUInt64LE(at(program), 8);
  if (c.prctl(PR_SET_SECCOMP, SECCOMP_FILTER as never, at(given) as never, 0, 0) !== 0)
    throw new Error("the filter was not taken");
}

/**
 * Tries, from inside, what must fail: a file made in `outside`, a file of it
 * read, a socket, a signal to the process that started this one.
 */
export function sealHolds(outside: string, kept: string, { network }: SealOptions = {}): boolean {
  const arch = machine();
  if (!arch) return false;
  const c = libc();
  const is = MACHINE[arch];
  const made = text(`${outside}/seal-${process.pid}`);
  const [O_WRONLY, O_CREAT] = [1, 0o100];
  return (
    c.open(ptr(made), O_WRONLY | O_CREAT | O_CLOEXEC, 0o600) < 0 &&
    c.open(ptr(text(kept)), O_CLOEXEC, 0) < 0 &&
    (network ? [1] : [1, 2, 10]).every((family) => call(c, REFUSED[arch][0], family, 1, 0) < 0) &&
    call(c, is.kill, process.ppid, 0) < 0
  );
}

/** Becomes `argv`, with `env` alone and no descriptor past the first three. Only returns by throwing. */
export function become(argv: string[], env: Record<string, string>): never {
  const c = libc();
  const CLOEXEC = 4;
  if (call(c, CLOSE_RANGE, 3, 0xffffffff, CLOEXEC) !== 0)
    throw new Error("descriptors would stay open");
  const list = (all: string[]) => {
    const held = all.map(text);
    return { held, at: new BigUint64Array([...held.map((one) => BigInt(ptr(one))), 0n]) };
  };
  const args = list(argv);
  const vars = list(Object.entries(env).map(([name, value]) => `${name}=${value}`));
  c.execve(ptr(args.held[0] as Buffer), ptr(args.at), ptr(vars.at));
  throw new Error(`could not start ${argv[0]}`);
}
