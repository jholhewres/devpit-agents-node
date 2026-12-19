import type { Pointer } from "bun:ffi";

/*
 * Who may use a file, on Windows: what file modes are elsewhere. Asked of the
 * system itself, as `icacls` answers in the computer's language. Anything not
 * read with certainty throws, and the file is then not used.
 */

const OWNER = 1;
const DACL = 4;
/** The list is this file's own: none of its folder's entries come with it. */
const PROTECTED = 0x80000000;
const FILE_OBJECT = 1;

/** Loaded when first asked for: a hook loads this file at every tool call, on every system. */
const ffi = () => require("bun:ffi") as typeof import("bun:ffi");
const ptr = (buffer: NodeJS.TypedArray) => ffi().ptr(buffer);

const open = () => ({
  ...ffi().dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["ptr", "i32", "ptr", "u32", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    GetNamedSecurityInfoW: {
      args: ["ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "u32",
    },
    SetNamedSecurityInfoW: {
      args: ["ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"],
      returns: "u32",
    },
    GetSecurityDescriptorDacl: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: ["ptr", "u32", "u32", "ptr", "ptr"],
      returns: "i32",
    },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: ["ptr", "u32", "ptr", "ptr"],
      returns: "i32",
    },
  }).symbols,
  ...ffi().dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    GetFileAttributesW: { args: ["ptr"], returns: "u32" },
  }).symbols,
});
let loaded: ReturnType<typeof open> | undefined;
/** Opened when first asked for: elsewhere there is no such library. */
const system = () => {
  loaded ??= open();
  return loaded;
};

/** The last buffers given to the system by address alone, which nothing else would keep from being freed. */
const kept: ArrayBufferView[] = [];
function keep<T extends ArrayBufferView>(buffer: T): T {
  if (kept.push(buffer) > 32) kept.shift();
  return buffer;
}
const wide = (text: string) => keep(Buffer.from(`${text}\0`, "utf16le"));
/** A path as these take it, past 260 characters too. */
const named = (path: string) => {
  if (!/^[A-Za-z]:[\\/]/.test(path) || path.includes("\0"))
    throw new Error(`Not a full path: ${path}`);
  return wide(`\\\\?\\${path.replaceAll("/", "\\")}`);
};
const slot = () => keep(new BigUint64Array(1));
const held = (at: BigUint64Array) => Number(at[0]) as Pointer;

function textAt(at: Pointer): string {
  const { read } = ffi();
  let text = "";
  for (let i = 0; ; i += 2) {
    const unit = read.u16(at, i);
    if (unit === 0) return text;
    text += String.fromCharCode(unit);
  }
}

/** What a call leaves in a place of its own, freed once read. */
function taken<T>(at: BigUint64Array, use: (at: Pointer) => T): T {
  const found = held(at);
  if (!found) throw new Error("Windows gave no answer");
  try {
    return use(found);
  } finally {
    system().LocalFree(found);
  }
}

function sidText(sid: Pointer): string {
  const out = slot();
  if (!system().ConvertSidToStringSidW(sid, ptr(out))) throw new Error("Cannot read an account");
  return taken(out, textAt);
}

let me: string | undefined;
/** This account, as Windows numbers it: `S-1-5-21-...`. */
export function mySid(): string {
  if (me) return me;
  const token = slot();
  const { OpenProcessToken, GetCurrentProcess, GetTokenInformation, CloseHandle } = system();
  const TOKEN_QUERY = 8;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, ptr(token)))
    throw new Error("Cannot tell which account this is");
  try {
    const user = keep(new BigUint64Array(32));
    const size = new Uint32Array(1);
    const TOKEN_USER = 1;
    if (!GetTokenInformation(held(token), TOKEN_USER, ptr(user), user.byteLength, ptr(size)))
      throw new Error("Cannot tell which account this is");
    me = sidText(held(user));
    return me;
  } finally {
    CloseHandle(held(token));
  }
}

const SYSTEM = "S-1-5-18";
/**
 * Whose rights are no news: this account's, the system's and its administrators',
 * who can take any file, and the two that stand for the owner.
 */
const TRUSTED = new Set([
  SYSTEM,
  "S-1-5-32-544",
  "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
  "S-1-3-0",
  "S-1-3-4",
]);
const trusted = (sid: string) => sid === mySid() || TRUSTED.has(sid);

/** An access list for this account and the system alone; `folder` gives it to what is made inside too. */
export const privateSddl = (folder = false) => {
  const on = folder ? "OICI" : "";
  return `D:P(A;${on};FA;;;${mySid()})(A;${on};FA;;;SY)`;
};

const accounts = new Map<string, string>();
/** The number of an account an access list may name by two letters. */
function accountOf(name: string): string {
  if (name.startsWith("S-")) return name;
  const known = accounts.get(name);
  if (known) return known;
  const out = slot();
  if (!system().ConvertStringSidToSidW(ptr(wide(name)), ptr(out)))
    throw new Error(`Unknown account ${name}`);
  const sid = taken(out, sidText);
  accounts.set(name, sid);
  return sid;
}

/** Rights as an access list names them, in pairs of letters. */
const RIGHTS: Record<string, number> = {
  GA: 0x10000000,
  GX: 0x20000000,
  GW: 0x40000000,
  GR: 0x80000000,
  RC: 0x20000,
  SD: 0x10000,
  WD: 0x40000,
  WO: 0x80000,
  FA: 0x1f01ff,
  FR: 0x120089,
  FW: 0x120116,
  FX: 0x1200a0,
  CC: 1,
  DC: 2,
  LC: 4,
  SW: 8,
  RP: 0x10,
  WP: 0x20,
  DT: 0x40,
  LO: 0x80,
  CR: 0x100,
};
function rightsOf(text: string): number {
  if (/^0x[0-9a-f]+$/i.test(text)) return Number(text);
  const pairs = text.match(/../g) ?? [];
  if (text.length % 2 || !pairs.every((pair) => pair in RIGHTS))
    throw new Error(`Unknown rights ${text}`);
  return pairs.reduce((all, pair) => (all | (RIGHTS[pair] as number)) >>> 0, 0);
}

/** Changes what a file holds, its rights or its name. */
const CHANGES =
  0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000;
/** Puts another folder in the place of this one, or of one inside it. */
const REPLACES = 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000;
/** Makes a file or a folder inside. */
const FILLS = 0x2 | 0x4 | 0x40000000;

/** What accounts other than this one, the system and its administrators may do. */
export type Others = {
  /** It belongs to one of them, who may then change its rights. */
  own: boolean;
  /** Anything at all, what is made inside included. */
  any: boolean;
  change: boolean;
  replace: boolean;
  fill: boolean;
};

/** What others may do by an owner and an access list, as text (SDDL). */
export function othersIn(sddl: string): Others {
  const [, owner, list] =
    /^O:(S-[\d-]+|[A-Z]{2})(?:G:(?:S-[\d-]+|[A-Z]{2}))?D:(.*)$/s.exec(sddl) ?? [];
  const [, entries] = /^[A-Z]*((?:\([^()]*\))*)$/.exec(list ?? "-") ?? [];
  // With no list at all everybody may do anything.
  if (!owner || entries === undefined || list?.includes("NO_ACCESS_CONTROL"))
    throw new Error("Cannot read who may use it");
  let any = 0;
  let here = 0;
  for (const [, entry = ""] of entries.matchAll(/\(([^()]*)\)/g)) {
    const [type = "", flags = "", rights = "", , , account = "", ...more] = entry.split(";");
    // What is taken away from somebody opens nothing.
    if (type === "D" || type === "OD" || type === "XD") continue;
    if (type !== "A" || more.length) throw new Error("Cannot read who may use it");
    if (trusted(accountOf(account))) continue;
    const given = rightsOf(rights);
    any |= given;
    // Meant for what is made inside, not for the folder.
    if (!/^(?:..)*IO/.test(flags)) here |= given;
  }
  return {
    own: !trusted(accountOf(owner)),
    any: any !== 0,
    change: (here & CHANGES) !== 0,
    replace: (here & REPLACES) !== 0,
    fill: (here & FILLS) !== 0,
  };
}

/** The owner and access list of a file or folder, as text. */
export function sddlOf(path: string): string {
  const { GetNamedSecurityInfoW, ConvertSecurityDescriptorToStringSecurityDescriptorW } = system();
  const found = slot();
  const failed = GetNamedSecurityInfoW(
    ptr(named(path)),
    FILE_OBJECT,
    OWNER | DACL,
    null,
    null,
    null,
    null,
    ptr(found),
  );
  if (failed) throw new Error(`Cannot tell who may use ${path} (${failed})`);
  return taken(found, (descriptor) => {
    const out = slot();
    if (
      !ConvertSecurityDescriptorToStringSecurityDescriptorW(
        descriptor,
        1,
        OWNER | DACL,
        ptr(out),
        null,
      )
    )
      throw new Error(`Cannot tell who may use ${path}`);
    return taken(out, textAt);
  });
}

/** What other accounts may do to a file or folder that is there. */
export const othersMay = (path: string): Others => othersIn(sddlOf(path));

/** Runs `use` with an access list in the form the system keeps it in. */
function described<T>(sddl: string, use: (descriptor: Pointer) => T): T {
  const out = slot();
  if (
    !system().ConvertStringSecurityDescriptorToSecurityDescriptorW(
      ptr(wide(sddl)),
      1,
      ptr(out),
      null,
    )
  )
    throw new Error("Cannot make an access list");
  return taken(out, use);
}

/** Leaves a file, or a folder and what is in it, to this account and the system alone. */
export function lockDown(path: string, folder = false): void {
  const { GetSecurityDescriptorDacl, SetNamedSecurityInfoW } = system();
  described(privateSddl(folder), (descriptor) => {
    const present = new Int32Array(1);
    const list = slot();
    const byDefault = new Int32Array(1);
    if (
      !GetSecurityDescriptorDacl(descriptor, ptr(present), ptr(list), ptr(byDefault)) ||
      !present[0] ||
      !held(list)
    )
      throw new Error("Cannot make an access list");
    const failed = SetNamedSecurityInfoW(
      ptr(named(path)),
      FILE_OBJECT,
      (DACL | PROTECTED) >>> 0,
      null,
      null,
      held(list),
      null,
    );
    if (failed) throw new Error(`Cannot close ${path} to other accounts (${failed})`);
  });
}

/** Makes a folder that is this account's alone from its first moment; false when it is there already. */
export function makePrivate(path: string): boolean {
  return described(privateSddl(true), (descriptor) => {
    // SECURITY_ATTRIBUTES: its size, the descriptor, and that no process inherits it.
    const attributes = keep(new BigUint64Array([24n, BigInt(descriptor), 0n]));
    return system().CreateDirectoryW(ptr(named(path)), ptr(attributes)) !== 0;
  });
}

/** What Windows marks a file or folder as, a link itself and not where it leads; undefined when it does not say. */
export function attributesOf(path: string): number | undefined {
  const found = system().GetFileAttributesW(ptr(named(path)));
  return found === 0xffffffff ? undefined : found;
}
