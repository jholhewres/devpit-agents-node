import type { Pointer } from "bun:ffi";

/** Loaded at the first call: a hook, which starts at every tool call, makes none. */
const ffi = () => require("bun:ffi") as typeof import("bun:ffi");
const ptr = (view: NodeJS.TypedArray, offset?: number): Pointer => ffi().ptr(view, offset);

/** The few calls of Windows' kernel32 the node makes; the library is opened at the first one. */
let opened: ReturnType<typeof open> | undefined;
const open = () =>
  ffi().dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
    Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
    Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    GetCurrentProcess: { args: [], returns: "u64" },
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
    SetInformationJobObject: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
    QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
    TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
    CreateMutexW: { args: ["ptr", "i32", "ptr"], returns: "u64" },
    WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
    ReleaseMutex: { args: ["u64"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetConsoleProcessList: { args: ["ptr", "u32"], returns: "u32" },
  }).symbols;
const kernel = () => {
  opened ??= open();
  return opened;
};

const SNAP_PROCESSES = 0x2;
const INVALID = 0xffffffffffffffffn;
const QUERY_LIMITED = 0x1000;
const SET_QUOTA_AND_TERMINATE = 0x100 | 0x1;
/** PROCESSENTRY32W on a 64-bit Windows: its size, and where its fields are. */
const ENTRY = { size: 568, pid: 8, ppid: 32, name: 44, nameChars: 260 };

export type WindowsProcess = {
  pid: number;
  ppid: number;
  /** The file it runs, without its folder. */
  name: string;
  /** When it started, in 100 ns since 1601; 0 when this account may not ask. */
  started: bigint;
  cpuMs: number;
};

function timesOf(pid: number): { started: bigint; cpuMs: number } {
  const k = kernel();
  const handle = k.OpenProcess(QUERY_LIMITED, 0, pid);
  if (!handle) return { started: 0n, cpuMs: 0 };
  try {
    const times = new BigUint64Array(4);
    const at = (i: number) => ptr(times, i * 8);
    if (!k.GetProcessTimes(handle, at(0), at(1), at(2), at(3))) return { started: 0n, cpuMs: 0 };
    // One that ended stays while somebody holds it open.
    if (times[1]) return { started: -1n, cpuMs: 0 };
    return {
      started: times[0] ?? 0n,
      cpuMs: Number(((times[2] ?? 0n) + (times[3] ?? 0n)) / 10_000n),
    };
  } finally {
    k.CloseHandle(handle);
  }
}

/** Every process of this computer that still runs. */
export function windowsProcesses(): WindowsProcess[] {
  const k = kernel();
  const snapshot = k.CreateToolhelp32Snapshot(SNAP_PROCESSES, 0);
  if (BigInt(snapshot) === INVALID) return [];
  const found: WindowsProcess[] = [];
  const entry = new Uint8Array(ENTRY.size);
  const view = new DataView(entry.buffer);
  view.setUint32(0, ENTRY.size, true);
  try {
    for (
      let more = k.Process32FirstW(snapshot, ptr(entry));
      more;
      more = k.Process32NextW(snapshot, ptr(entry))
    ) {
      const pid = view.getUint32(ENTRY.pid, true);
      const times = timesOf(pid);
      if (times.started < 0n) continue;
      let name = "";
      for (let i = 0; i < ENTRY.nameChars; i++) {
        const code = view.getUint16(ENTRY.name + 2 * i, true);
        if (!code) break;
        name += String.fromCharCode(code);
      }
      found.push({ pid, ppid: view.getUint32(ENTRY.ppid, true), name, ...times });
    }
  } finally {
    k.CloseHandle(snapshot);
  }
  return found;
}

/** The file a process runs, with its folder; undefined when this account may not ask. */
export function imageOf(pid: number): string | undefined {
  const k = kernel();
  const handle = k.OpenProcess(QUERY_LIMITED, 0, pid);
  if (!handle) return undefined;
  try {
    const text = new Uint16Array(32_768);
    const size = new Uint32Array([text.length]);
    if (!k.QueryFullProcessImageNameW(handle, 0, ptr(text), ptr(size))) return undefined;
    return Buffer.from(text.buffer, 0, 2 * (size[0] ?? 0)).toString("utf16le");
  } finally {
    k.CloseHandle(handle);
  }
}

/** Whether this process is alone in its console: Windows opened one for it, and closes it when it ends. */
export const ownConsole = (): boolean =>
  kernel().GetConsoleProcessList(ptr(new Uint32Array(2)), 2) === 1;

/** Ends a process and all it started, at once. */
export function endTree(pid: number): void {
  const all = windowsProcesses();
  const tree = all.filter((p) => p.pid === pid);
  // A pid is used again: a child never started before its parent.
  for (const parent of tree)
    tree.push(
      ...all.filter(
        (p) => p.ppid === parent.pid && p.started >= parent.started && !tree.includes(p),
      ),
    );
  for (const one of tree)
    try {
      process.kill(one.pid, "SIGKILL");
    } catch {
      // It ended by itself.
    }
}

const KILL_ON_CLOSE = 0x2000;
const EXTENDED_LIMITS = 9;
/** JOBOBJECT_EXTENDED_LIMIT_INFORMATION on a 64-bit Windows, and where its flags are. */
const LIMITS = { size: 144, flags: 16 };

/** A set of processes that ends as one: what its members start is in it too, however detached. */
export class Job {
  private constructor(private readonly handle: number | bigint) {}

  /** One whose processes end when it is ended, or when the process that made it does. */
  static make(): Job {
    const k = kernel();
    const handle = k.CreateJobObjectW(null, null);
    const limits = new Uint8Array(LIMITS.size);
    new DataView(limits.buffer).setUint32(LIMITS.flags, KILL_ON_CLOSE, true);
    if (!handle || !k.SetInformationJobObject(handle, EXTENDED_LIMITS, ptr(limits), LIMITS.size))
      throw new Error("Windows gave no job to hold the processes in.");
    return new Job(handle);
  }

  /** Puts a process in it, this one by default; false when it is gone or may not be. */
  add(pid?: number): boolean {
    const k = kernel();
    if (pid === undefined)
      return k.AssignProcessToJobObject(this.handle, k.GetCurrentProcess()) !== 0;
    const process = k.OpenProcess(SET_QUOTA_AND_TERMINATE, 0, pid);
    if (!process) return false;
    try {
      return k.AssignProcessToJobObject(this.handle, process) !== 0;
    } finally {
      k.CloseHandle(process);
    }
  }

  end(): void {
    kernel().TerminateJobObject(this.handle, 1);
  }

  /** Lets go of it, which ends what it still holds. */
  close(): void {
    kernel().CloseHandle(this.handle);
  }
}

/** Waited for and had: free, or left by a process that ended while it held it. */
const HAD = [0, 0x80];

/**
 * Holds a name, one for the whole computer, until let go of, or until this process ends, however it ends;
 * undefined while another process holds it.
 */
export function holdName(name: string): (() => void) | undefined {
  const k = kernel();
  const text = new Uint16Array([...`Global\\${name}\0`].map((c) => c.charCodeAt(0)));
  const handle = k.CreateMutexW(null, 0, ptr(text));
  if (!handle) return undefined;
  if (!HAD.includes(k.WaitForSingleObject(handle, 0))) {
    k.CloseHandle(handle);
    return undefined;
  }
  return () => {
    k.ReleaseMutex(handle);
    k.CloseHandle(handle);
  };
}
