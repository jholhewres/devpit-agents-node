import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

/** What the other account gets when it reads a file, and whether it could write there. */
function asOther(script: string): string {
  const out = `${BASE}\\out\\said.txt`;
  rmSync(out, { force: true });
  const run = `
    $p = ConvertTo-SecureString $env:DPN_OTHER_PASS -AsPlainText -Force
    $c = New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\\$env:DPN_OTHER", $p)
    $a = '/d /c "(${script}) > ${out} 2>&1"'
    Start-Process cmd.exe -ArgumentList $a -Credential $c -WorkingDirectory C:\\ -Wait -WindowStyle Hidden`;
  const ran = spawnSync("powershell.exe", ["-NoProfile", "-Command", run], {
    encoding: "utf8",
    timeout: 20_000,
    // That of the PowerShell the tests were started from is of another version.
    env: { ...process.env, PSModulePath: "" },
  });
  if (!existsSync(out)) throw new Error(`the other account did not run: ${ran.stderr}`);
  return readFileSync(out, "utf8");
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
    expect(asOther(`type ${BASE}\\open.txt`)).toContain("anybody-reads");
    for (const path of [paths.credentials, paths.secrets, join(paths.run, "later")]) {
      const said = asOther(`type ${path} & echo x >> ${path} & echo done`);
      expect(said).toContain("done");
      expect(said).not.toContain("very-secret");
    }
    expect(asOther(`dir /b ${home} & echo done`)).not.toContain("credentials");
    expect(await readJson(paths.credentials)).toEqual({ token: "very-secret" });
  }, 60_000);

  test("abuse case: a home others could read is closed, with what is in it", async () => {
    const home = `${BASE}\\old`;
    mkdirSync(home);
    writeFileSync(`${home}\\secrets.json`, "{}");
    expect(othersMay(`${home}\\secrets.json`).any).toBe(true);
    expect(await privateDir(home)).toBe(slashed(home));
    expect(othersMay(home).any).toBe(false);
    expect(othersMay(`${home}\\secrets.json`).any).toBe(false);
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
    expect(readJson(file)).rejects.toThrow("other accounts");
    symlinkSync(`${BASE}\\out`, `${BASE}\\led`, "junction");
    expect(readJson(`${BASE}\\led`)).rejects.toThrow("link");
    expect(await readJson(`${BASE}\\nothing.json`)).toBeUndefined();
  });

  test("abuse case: nothing private is kept where others may change the way to it", async () => {
    for (const dir of [`${BASE}\\out\\home`, `${BASE}\\led\\home`, "C:\\dpn-acl-none\\home"]) {
      expect(privateDir(dir), dir).rejects.toThrow("other accounts");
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
    expect(ownProfile(profile)).rejects.toThrow("other accounts");
    expect(ownEntry(`${profile}\\skills\\one`)).rejects.toThrow("other accounts");
    await ownEntry(`${profile}\\settings.json`);
    expect(ownProfile(`${BASE}\\out\\profile`)).rejects.toThrow("other accounts");
  });

  test("the operator's own Claude Code folder is taken as it is", async () => {
    const own = join(process.env.USERPROFILE as string, ".claude");
    mkdirSync(own, { recursive: true });
    expect(await ownProfile(own)).toBe(true);
  });
});
