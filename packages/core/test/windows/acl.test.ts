import { dlopen, type Pointer, ptr } from "bun:ffi";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ownEntry, ownProfile, privateDir, readJson, writePrivateFile } from "../../src/files.ts";
import { nodePaths } from "../../src/paths.ts";
import { SecretStore } from "../../src/secrets.ts";
import { mySid, othersIn, othersMay, sddlOf } from "../../src/windows/acl.ts";
import { slashed, windows } from "./place.ts";

/** Another account of the computer, made by the CI alone: `DPN_OTHER` is its name, `DPN_OTHER_PASS` its password. */
const { DPN_OTHER: other, DPN_OTHER_PASS: pass } = process.env;
const BASE = "C:\\dpn-acl";

const icacls = (...args: string[]) => {
  const ran = spawnSync("icacls.exe", args, { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(ran.stdout + ran.stderr);
};

/** Runs `look` as the other account: what this thread opens meanwhile is opened with its rights. */
function asOther<T>(look: () => T): T {
  const { LogonUserW, ImpersonateLoggedOnUser, RevertToSelf } = dlopen("advapi32.dll", {
    LogonUserW: { args: ["ptr", "ptr", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    ImpersonateLoggedOnUser: { args: ["ptr"], returns: "i32" },
    RevertToSelf: { args: [], returns: "i32" },
  }).symbols;
  const wide = (text = "") => ptr(Buffer.from(`${text}\0`, "utf16le"));
  const token = new BigUint64Array(1);
  const NETWORK = 3;
  if (!LogonUserW(wide(other), wide("."), wide(pass), NETWORK, 0, ptr(token)))
    throw new Error("the other account did not log on");
  if (!ImpersonateLoggedOnUser(Number(token[0]) as Pointer)) throw new Error("not the other one");
  try {
    return look();
  } finally {
    RevertToSelf();
  }
}

test.skipIf(!windows)("who may use a file is read from its list, or not at all", () => {
  const mine = `O:${mySid()}D:P(A;OICI;FA;;;${mySid()})(A;OICI;FA;;;SY)`;
  const none = { own: false, any: false, change: false, replace: false, fill: false };
  expect(othersIn(mine)).toEqual(none);
  expect(othersIn(`O:BAD:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(D;;FA;;;WD)`)).toEqual(none);
  expect(othersIn(`${mine}(A;;FR;;;BU)`)).toEqual({ ...none, any: true });
  expect(othersIn(`${mine}(A;OICIIO;0x1301bf;;;AU)`)).toEqual({ ...none, any: true });
  expect(othersIn(`${mine}(A;;LC;;;AU)`)).toEqual({ ...none, any: true, change: true, fill: true });
  expect(othersIn(`${mine}(A;;0x1301bf;;;WD)`)).toMatchObject({ change: true, replace: true });
  expect(othersIn(`O:BUD:P(A;;FA;;;SY)`)).toEqual({ ...none, own: true });
  for (const odd of [
    "",
    "D:(A;;FA;;;SY)",
    `O:${mySid()}`,
    `O:${mySid()}D:NO_ACCESS_CONTROL`,
    `${mine}(XA;;FR;;;WD;(Member_of {SID(BA)}))`,
    `${mine}(OA;;CR;ab721a53-1e2f-11d0-9819-00aa0040529b;;WD)`,
    `${mine}(A;;ZZ;;;WD)`,
  ])
    expect(() => othersIn(odd), odd).toThrow();
});

describe.skipIf(!windows)("the node's secrets, on Windows", () => {
  beforeAll(() => {
    rmSync(BASE, { recursive: true, force: true });
    mkdirSync(`${BASE}\\out`, { recursive: true });
    // As a folder of the computer anybody may read; `out` anybody may write to.
    icacls(BASE, "/inheritance:r", "/grant:r", `*${mySid()}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F");
    icacls(BASE, "/grant", "*S-1-5-32-545:(OI)(CI)RX");
    icacls(`${BASE}\\out`, "/grant", "*S-1-5-32-545:(OI)(CI)M");
  });
  afterAll(() => rmSync(BASE, { recursive: true, force: true }));

  test("abuse case: another account of the computer reads none of the node's files", async () => {
    const home = `${BASE}\\home`;
    const paths = nodePaths(home);
    await writePrivateFile(paths.credentials, '{"token":"very-secret"}');
    await new SecretStore(paths.secrets).set("KEY", "very-secret");
    mkdirSync(paths.run, { recursive: true });
    writeFileSync(join(paths.run, "later"), "very-secret");
    for (const path of [
      home,
      paths.credentials,
      paths.secrets,
      paths.run,
      join(paths.run, "later"),
    ])
      expect(othersMay(path).any, sddlOf(path)).toBe(false);
    if (!other || !pass) return;
    writeFileSync(`${BASE}\\open.txt`, "anybody-reads");
    // It is another account, that reads what it may.
    expect(asOther(() => readFileSync(`${BASE}\\open.txt`, "utf8"))).toBe("anybody-reads");
    for (const path of [paths.credentials, paths.secrets, join(paths.run, "later")]) {
      expect(() => asOther(() => readFileSync(path, "utf8")), path).toThrow("EPERM");
      expect(() => asOther(() => appendFileSync(path, "x")), path).toThrow("EPERM");
    }
    expect(() => asOther(() => readdirSync(home))).toThrow("EPERM");
    expect(() => asOther(() => writeFileSync(join(home, "new"), "x"))).toThrow("EPERM");
    expect(await readJson(paths.credentials)).toEqual({ token: "very-secret" });
  });

  test("abuse case: a home others could read is closed, with what is in it", async () => {
    const home = `${BASE}\\old`;
    mkdirSync(home);
    writeFileSync(`${home}\\secrets.json`, "{}");
    expect(othersMay(`${home}\\secrets.json`).any).toBe(true);
    expect(await privateDir(home)).toBe(slashed(home));
    expect(othersMay(home).any).toBe(false);
    expect(othersMay(`${home}\\secrets.json`).any).toBe(false);
  });

  test("abuse case: a home others could change is refused with what they put in it", async () => {
    const home = `${BASE}\\planted`;
    mkdirSync(home);
    icacls(home, "/grant", "*S-1-5-32-545:(OI)(CI)M");
    mkdirSync(`${home}\\agents`);
    await expect(privateDir(home)).rejects.toThrow("other accounts");
    // Nor on the next try, nor empty: what is put there meanwhile would stay.
    await expect(privateDir(home)).rejects.toThrow("other accounts");
    rmSync(`${home}\\agents`, { recursive: true });
    await expect(privateDir(home)).rejects.toThrow("other accounts");
    expect(othersMay(home).change).toBe(true);
  });

  test("abuse case: a link where another account could have made it is not followed", async () => {
    const own = `${BASE}\\own`;
    mkdirSync(own);
    // As in `C:\\`: others add folders here, and change none that is there.
    const shared = `${BASE}\\shared`;
    mkdirSync(shared);
    icacls(shared, "/grant", "*S-1-5-32-545:(AD)");
    symlinkSync(own, `${shared}\\profile`, "junction");
    await expect(ownProfile(`${shared}\\profile`)).rejects.toThrow("other accounts");
    await expect(privateDir(`${shared}\\profile`)).rejects.toThrow("other accounts");
    const run = (line: string) =>
      spawnSync("cmd.exe", ["/d", "/c", line], {
        encoding: "utf8",
        windowsVerbatimArguments: true,
      });
    const volume = run("mountvol C: /L").stdout.trim();
    expect(volume).toStartWith("\\\\?\\Volume{");
    run(`mklink /J ${shared}\\volume ${volume}${own.slice(3)}`);
    expect(existsSync(`${shared}\\volume`)).toBe(true);
    await expect(ownProfile(`${shared}\\volume`)).rejects.toThrow("other accounts");
    expect(await ownProfile(own)).toBe(true);
    // One that leads to a folder beside it, and one to the drive itself.
    mkdirSync(`${shared}\\beside`);
    expect(await ownProfile(`${shared}\\beside`)).toBe(true);
    run(`mklink /J ${shared}\\sibling ${volume}${shared.slice(3)}\\beside`);
    run(`mklink /J ${shared}\\drive ${volume}`);
    for (const name of ["sibling", "drive"]) {
      expect(existsSync(`${shared}\\${name}`), name).toBe(true);
      await expect(ownProfile(`${shared}\\${name}`), name).rejects.toThrow("other accounts");
    }
  });

  test("abuse case: a secret others could read is closed and told; one they can change is refused", async () => {
    const file = `${BASE}\\token.json`;
    writeFileSync(file, "{}");
    const told: string[] = [];
    expect(await readJson(file)).toEqual({});
    expect(await readJson(file, (path) => told.push(path))).toEqual({});
    expect(told).toEqual([file]);
    expect(othersMay(file).any).toBe(false);
    icacls(file, "/grant", "*S-1-5-32-545:M");
    await expect(readJson(file)).rejects.toThrow("other accounts");
    symlinkSync(`${BASE}\\out`, `${BASE}\\led`, "junction");
    await expect(readJson(`${BASE}\\led`)).rejects.toThrow("link");
    expect(await readJson(`${BASE}\\nothing.json`)).toBeUndefined();
  });

  test("abuse case: nothing private is kept where others may change the way to it", async () => {
    for (const dir of [`${BASE}\\out\\home`, `${BASE}\\led\\home`, "C:\\dpn-acl-none\\home"]) {
      await expect(privateDir(dir), dir).rejects.toThrow("other accounts");
      expect(existsSync(dir)).toBe(false);
    }
  });

  test("abuse case: a profile others may change is refused", async () => {
    const profile = `${BASE}\\home\\profile`;
    expect(await ownProfile(profile)).toBe(false);
    mkdirSync(`${profile}\\skills`, { recursive: true });
    writeFileSync(`${profile}\\settings.json`, "{}");
    writeFileSync(`${profile}\\skills\\one`, "x");
    expect(await ownProfile(profile)).toBe(true);
    icacls(`${profile}\\skills\\one`, "/grant", "*S-1-5-32-545:M");
    await expect(ownProfile(profile)).rejects.toThrow("other accounts");
    await expect(ownEntry(`${profile}\\skills\\one`)).rejects.toThrow("other accounts");
    await ownEntry(`${profile}\\settings.json`);
    await expect(ownProfile(`${BASE}\\out\\profile`)).rejects.toThrow("other accounts");
  });

  test("the operator's own Claude Code folder is taken as it is", async () => {
    const own = join(process.env.USERPROFILE as string, ".claude");
    mkdirSync(own, { recursive: true });
    expect(await ownProfile(own)).toBe(true);
  });
});
