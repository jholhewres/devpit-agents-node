import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync, statSync } from "node:fs";
import type { Which } from "./bubblewrap.ts";

/** The kernel's own numbers, the same on x64 and arm64. */
const CREATE_RULESET = 444;
const RESTRICT_SELF = 446;
/** Not the same on both. */
const KEYCTL = process.arch === "arm64" ? 219 : 250;
const KEY_RING_ID = 0;
const JOIN_SESSION = 1;
const SESSION_RING = -3n;
const ASK_VERSION = 1;
const SCOPE_ABSTRACT_SOCKETS = 1n;
const PR_SET_NO_NEW_PRIVS = 38;
/** The first Landlock that can keep a process from others' abstract sockets (Linux 6.12). */
const SCOPES_FROM = 6;

function libc() {
  const symbols = {
    syscall: {
      args: [FFIType.i64, FFIType.ptr, FFIType.u64, FFIType.u64],
      returns: FFIType.i64,
    },
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
    execv: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  } as const;
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  let why: unknown;
  for (const name of ["libc.so.6", `libc.musl-${arch}.so.1`])
    try {
      return dlopen(name, symbols).symbols;
    } catch (error) {
      why = error;
    }
  throw why;
}

/** Whether this kernel can keep a process from the abstract sockets of others. */
export function canScope(): boolean {
  if (process.platform !== "linux") return false;
  try {
    return Number(libc().syscall(CREATE_RULESET, null, 0, ASK_VERSION)) >= SCOPES_FROM;
  } catch {
    return false;
  }
}

/** The sockets that have no file and that something listens on; undefined when it cannot be told. */
export function abstractListeners(
  table = () => readFileSync("/proc/net/unix", "utf8"),
): string[] | undefined {
  try {
    const names = table()
      .split("\n")
      .flatMap((line) => {
        // Num RefCount Protocol Flags Type St Inode Path; this flag is a socket that listens.
        const [, , , flags, , , , path] = line.trim().split(/\s+/);
        const listens = (Number.parseInt(flags ?? "", 16) & 0x10000) !== 0;
        return listens && path?.startsWith("@") ? [path] : [];
      });
    return [...new Set(names)];
  } catch {
    return undefined;
  }
}

/**
 * Becomes `cmd`, once the folders named before it are the ones that were allowed. It can reach no abstract socket made outside: they have no
 * file, so hiding files does not hide them (a desktop's X server has one). Only
 * returns by throwing.
 */
export function becomeScoped([same = "", ...cmd]: string[]): never {
  // A folder put in the place of the allowed one after it was looked at is seen here.
  for (const { path, is } of JSON.parse(same) as Which[]) {
    const { dev, ino } = statSync(path, { bigint: true });
    if (`${dev}:${ino}` !== is) throw new Error(`${path} changed as this started`);
  }
  const [file] = cmd;
  if (!file?.startsWith("/")) throw new Error("a program is named by its whole path");
  const c = libc();
  if (canScope()) scope(c);
  ownKeyring(c);
  const held = cmd.map((arg) => Buffer.from(`${arg}\0`));
  const argv = new BigUint64Array([...held.map((arg) => BigInt(ptr(arg))), 0n]);
  c.execv(ptr(held[0] as Buffer), ptr(argv));
  throw new Error(`could not start ${file}`);
}

/**
 * Leaves the keyring it shares with all that tmux started: what one keeps in the
 * kernel there, another would read. Where no process may use keyrings, none is shared.
 */
function ownKeyring(c: ReturnType<typeof libc>): void {
  if (Number(c.syscall(KEYCTL, JOIN_SESSION as never, 0, 0)) >= 0) return;
  if (Number(c.syscall(KEYCTL, KEY_RING_ID as never, BigInt.asUintN(64, SESSION_RING), 0)) >= 0)
    throw new Error("the kernel keeps the keyring shared");
}

function scope(c: ReturnType<typeof libc>): void {
  // Files, network, scope: only the last one is asked for.
  const rules = new BigUint64Array([0n, 0n, SCOPE_ABSTRACT_SOCKETS]);
  const fd = Number(c.syscall(CREATE_RULESET, ptr(rules), rules.byteLength, 0));
  if (fd < 0) throw new Error("the kernel refused the scope");
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) !== 0) throw new Error("privileges stay open");
  // The second argument is the descriptor, which the same signature passes as an address.
  if (Number(c.syscall(RESTRICT_SELF, fd as never, 0, 0)) !== 0)
    throw new Error("the scope was not taken");
}
