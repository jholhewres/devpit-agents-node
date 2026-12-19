import { generateKeyPairSync, type KeyObject, randomUUID, sign } from "node:crypto";
import { lstat, mkdir, readdir, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { digestOf } from "@devpit/node-core";
import {
  type ApprovalKey,
  canonicalJson,
  type SignedSpecialistGrant,
  type SignedSpecialistPackage,
  type SignedSpecialistWithdrawals,
  type SpecialistGrant,
  type SpecialistPackage,
  type SpecialistRunGrant,
} from "@devpit/protocol";
import { fakeBin } from "./fake-bin.ts";

/** A key made for this test run alone. */
export function testKey(id: string): { key: ApprovalKey; secret: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    key: { id, publicKey: publicKey.export({ format: "jwk" }).x as string },
    secret: privateKey,
  };
}
type Signer = ReturnType<typeof testKey>;

const signature = (what: unknown, { secret }: Signer) =>
  sign(null, Buffer.from(canonicalJson(what)), secret).toString("base64url");

export const pentest = (over: Partial<SpecialistPackage> = {}): SpecialistPackage => ({
  kind: "specialist.package",
  format: 1,
  id: "pentest",
  version: "1.0.0",
  name: "Pentest",
  about: "Attacks your code in an isolated environment.",
  instructions: "Look for holes an attacker could use.",
  job: "devflow.attack",
  tools: ["read"],
  install: [],
  runtimes: [],
  limits: { level: "read-only", seconds: 3600 },
  withdrawals: 1,
  issuedAt: "2026-12-19T12:00:00.000Z",
  ...over,
});

export const signedPackage = (by: Signer, pkg = pentest()): SignedSpecialistPackage => ({
  package: pkg,
  keyId: by.key.id,
  signature: signature(pkg, by),
});

export function signedList(
  by: Signer,
  number = 1,
  versions: { id: string; version: string }[] = [],
): SignedSpecialistWithdrawals {
  const withdrawals = {
    kind: "specialist.withdrawals" as const,
    number,
    versions,
    issuedAt: "2026-12-19T12:00:00.000Z",
  };
  return { withdrawals, keyId: by.key.id, signature: signature(withdrawals, by) };
}

const click = (at = Date.now()) => ({
  id: randomUUID(),
  nodeId: "n1",
  basis: { kind: "click" as const, ref: "click1", by: "u1" },
  issuedAt: new Date(at).toISOString(),
  expiresAt: new Date(at + 60_000).toISOString(),
});

export const signedGrant = (by: Signer, grant: SpecialistGrant): SignedSpecialistGrant => ({
  grant,
  keyId: by.key.id,
  signature: signature(grant, by),
});

export const installGrant = (by: Signer, pkg: SpecialistPackage, over: object = {}) =>
  signedGrant(by, {
    ...click(),
    kind: "specialist.install",
    specialist: pkg.id,
    version: pkg.version,
    digest: digestOf(pkg),
    runtimes: [],
    ...over,
  } as SpecialistGrant);

export const runGrant = (by: Signer, folder: string, over: Partial<SpecialistRunGrant> = {}) =>
  signedGrant(by, {
    ...click(),
    kind: "specialist.run",
    specialist: "pentest",
    version: "1.0.0",
    runId: "run1",
    agentId: "a1",
    folder,
    paths: ["src"],
    share: false,
    ...over,
  });

export const installOrder = (
  publisher: Signer,
  cloud: Signer,
  pkg = pentest(),
  list = signedList(publisher),
) => ({
  v: 1 as const,
  type: "specialist.install" as const,
  requestId: randomUUID(),
  package: signedPackage(publisher, pkg),
  withdrawals: list,
  approval: installGrant(cloud, pkg),
});

/** devflow's release as its site serves it, signed as minisign does with a key of this test. */
export async function fakeRelease(dir: string, script: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = Buffer.from("testkey1");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const folder = join(dir, "release");
  await fakeBin(folder, "devflow", script);
  const packed = join(dir, "devflow.tar.gz");
  Bun.spawnSync(["tar", "-czf", packed, "-C", folder, "devflow"]);
  const archive = new Uint8Array(await Bun.file(packed).arrayBuffer());
  const sha256 = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  const name = "devflow_0.8.0_linux_amd64.tar.gz";
  const signed = (text: string) => {
    const hash = new Bun.CryptoHasher("blake2b512").update(text).digest();
    const sig = Buffer.concat([Buffer.from("ED"), id, sign(null, hash, privateKey)]);
    return `untrusted comment: test\n${sig.toString("base64")}\n`;
  };
  const sums = `${sha256}  ${name}\n`;
  /** What the site answers, by the end of the address; a test may change it. */
  const files: Record<string, string | Uint8Array> = {
    [name]: archive,
    "checksums.txt": sums,
    "checksums.txt.minisig": signed(sums),
  };
  const asked: string[] = [];
  return {
    files,
    asked,
    signed,
    key: Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64"),
    tool: {
      tool: "devflow" as const,
      version: "0.8.0",
      archives: { "linux-x64": { sha256, bytes: archive.byteLength } },
    },
    fetch: (async (url: string) => {
      asked.push(url);
      const file = files[url.split("/").at(-1) ?? ""];
      return file === undefined ? new Response("", { status: 404 }) : new Response(file);
    }) as unknown as typeof fetch,
  };
}

/** A small project in git, whose tests run with a stand-in for Vitest that runs the real file. */
export async function sampleProject(dir: string): Promise<void> {
  const vitest = join(dir, "node_modules", "vitest");
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
  await mkdir(vitest, { recursive: true });
  const write = (path: string, text: string) => writeFile(join(dir, path), text);
  await write(
    "package.json",
    JSON.stringify({ type: "module", devDependencies: { vitest: "3.0.0" } }),
  );
  await write(".gitignore", "node_modules\n");
  await write("src/a.js", "export const open = (path) => path;\n");
  const manifest = { name: "vitest", type: "module", exports: "./index.mjs" };
  await writeFile(join(vitest, "package.json"), JSON.stringify(manifest));
  await writeFile(
    join(vitest, "index.mjs"),
    "export const tests = [];\nexport const test = (name, run) => tests.push({ name, run });\n",
  );
  await writeFile(
    join(vitest, "cli.mjs"),
    `#!/usr/bin/env node
import { resolve } from "node:path";
import { tests } from "./index.mjs";
const file = process.argv.at(-1);
await import(resolve(file));
let failed = 0;
for (const { name, run } of tests) {
  try { await run(); console.log(" ✓ " + file + " > " + name); }
  catch (error) { failed++; console.log(" FAIL  " + file + " > " + name + "\\nAssertionError: " + error.message); }
}
console.log("\\n Tests  " + (failed ? failed + " failed" : tests.length + " passed") + " (" + tests.length + ")");
process.exit(failed ? 1 : 0);
`,
    { mode: 0o755 },
  );
  await symlink("../vitest/cli.mjs", join(dir, "node_modules", ".bin", "vitest"));
  const who = ["-c", "user.name=t", "-c", "user.email=t@localhost"];
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    [...who, "commit", "-qm", "first"],
  ])
    Bun.spawnSync(["git", "-C", dir, ...args]);
}

/** Every file below a folder and its content, links as links: what changed shows. */
export async function treeOfFiles(dir: string): Promise<string> {
  const out: string[] = [];
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const is = await lstat(join(dir, name));
    const content = is.isFile() ? Bun.hash(await Bun.file(join(dir, name)).arrayBuffer()) : "";
    out.push(
      `${name} ${is.mode} ${is.isSymbolicLink() ? await readlink(join(dir, name)) : content}`,
    );
  }
  return out.join("\n");
}
