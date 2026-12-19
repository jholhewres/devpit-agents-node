import { createPublicKey, verify } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpecialistPackage, SpecialistPlatform } from "@devpit/protocol";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { privateDir } from "../files.ts";
import { SpecialistRefused } from "./signed.ts";

type Tool = SpecialistPackage["install"][number];

const RELEASES = "https://github.com/jholhewres/devflow/releases/download";
/** devflow's own release key, as minisign writes it. */
const RELEASE_KEY = "RWQTOZOiXgGYDBHQBCICVyR3H11ac+vgPI4/NBDBaU4J6VG5DKz8RwT5";
const ASSET: Record<SpecialistPlatform, string> = {
  "linux-x64": "linux_amd64",
  "linux-arm64": "linux_arm64",
  "darwin-x64": "darwin_amd64",
  "darwin-arm64": "darwin_arm64",
};
const DOWNLOAD_MS = 10 * 60_000;
const MAX_HOPS = 5;
const MAX_TEXT = 64 * 1024;

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const altered = (what: string) =>
  new SpecialistRefused(
    "download_altered",
    `${what} is not what devpit signed for; nothing was installed.`,
  );

/** Whether `text` carries minisign's signature by `key` (prehashed, as devflow signs). */
export function minisigned(text: Uint8Array, signature: string, key = RELEASE_KEY): boolean {
  try {
    const pub = Buffer.from(key, "base64");
    const sig = Buffer.from(signature.split("\n")[1] ?? "", "base64");
    if (pub.length !== 42 || sig.length !== 74 || sig.toString("latin1", 0, 2) !== "ED")
      return false;
    if (!sig.subarray(2, 10).equals(pub.subarray(2, 10))) return false;
    const x = pub.subarray(10).toString("base64url");
    const hash = new Bun.CryptoHasher("blake2b512").update(text).digest();
    return verify(
      null,
      hash,
      createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }),
      sig.subarray(10),
    );
  } catch {
    return false;
  }
}

/** A file over https, no hop off it, and never more than `max` bytes. */
async function download(url: string, max: number, doFetch: typeof fetch): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(DOWNLOAD_MS);
  let at = url;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (!at.startsWith("https://")) break;
    const answer = await doFetch(at, { redirect: "manual", signal });
    const next = answer.headers.get("location");
    if (answer.status >= 300 && answer.status < 400 && next) {
      await answer.body?.cancel().catch(() => {});
      at = new URL(next, at).href;
      continue;
    }
    if (!answer.ok || !answer.body) break;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of answer.body) {
      size += chunk.byteLength;
      if (size > max) throw altered("The download");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new SpecialistRefused("download_failed", "devflow could not be downloaded.");
}

export type DevflowOptions = {
  /** The node's own folder for it, apart from any devflow of the operator's. */
  dir: string;
  platform: SpecialistPlatform;
  exec?: Exec;
  fetch?: typeof fetch;
  /** Another one only in tests. */
  releaseKey?: string;
};

/**
 * The devflow a Specialist runs: the exact version its package names, in the
 * node's folder. It is in no PATH and registered nowhere, so the devflow the
 * operator uses, its settings and its plugin stay as they are.
 */
export class Devflow {
  private readonly exec: Exec;
  constructor(private readonly options: DevflowOptions) {
    this.exec = options.exec ?? defaultExec;
  }

  private folder(version: string): string {
    return join(this.options.dir, version);
  }

  /** The binary of this version, once it is as it was installed; undefined when it is not there. */
  async find({ version }: Tool): Promise<string | undefined> {
    const folder = this.folder(version);
    const binary = join(folder, "devflow");
    const [bytes, kept] = await Promise.all([
      readFile(binary).catch(() => undefined),
      readFile(join(folder, "sha256"), "utf8").catch(() => undefined),
    ]);
    return bytes && sha256(bytes) === kept?.trim() ? binary : undefined;
  }

  /** Downloads and keeps a version: by the package's checksum, and by devflow's own signed list. */
  async install(tool: Tool): Promise<void> {
    if (await this.find(tool)) return;
    const { platform, fetch: doFetch = fetch, releaseKey } = this.options;
    const archive = tool.archives[platform];
    if (!archive)
      throw new SpecialistRefused("platform", "This Specialist has no devflow for this computer.");
    const { version } = tool;
    const name = `devflow_${version}_${ASSET[platform]}.tar.gz`;
    const at = `${RELEASES}/v${version}`;
    const [bytes, sums, signature] = await Promise.all([
      download(`${at}/${name}`, archive.bytes, doFetch),
      download(`${at}/checksums.txt`, MAX_TEXT, doFetch),
      download(`${at}/checksums.txt.minisig`, MAX_TEXT, doFetch),
    ]);
    if (bytes.byteLength !== archive.bytes || sha256(bytes) !== archive.sha256)
      throw altered("The download");
    const text = new TextDecoder();
    if (!minisigned(sums, text.decode(signature), releaseKey)) throw altered("devflow's release");
    if (!text.decode(sums).split("\n").includes(`${archive.sha256}  ${name}`))
      throw altered("devflow's release");

    const dir = await privateDir(this.options.dir);
    const scratch = await mkdtemp(join(dir, ".new-"));
    try {
      const packed = join(scratch, "archive");
      const folder = join(scratch, "version");
      await mkdir(folder, { mode: 0o700 });
      await writeFile(packed, bytes, { mode: 0o600 });
      // Its one program by name: nothing else in the archive is written.
      const out = await this.exec(["tar", "-xzf", packed, "-C", folder, "--", "devflow"], {
        timeoutMs: 60_000,
      });
      const binary = join(folder, "devflow");
      if (out.code !== 0 || !(await stat(binary).catch(() => undefined))?.isFile())
        throw new SpecialistRefused("tool_failed", "devflow's archive could not be opened.");
      await chmod(binary, 0o700);
      const said = await this.exec([binary, "--version"], {
        timeoutMs: 20_000,
        env: { PATH: "/usr/bin:/bin", HOME: scratch, DEVFLOW_NO_UPDATE: "1" },
      });
      if (said.code !== 0 || said.stdout.trim() !== `devflow ${version}`)
        throw new SpecialistRefused("tool_failed", "devflow does not run on this computer.");
      await writeFile(join(folder, "sha256"), `${sha256(await readFile(binary))}\n`, {
        mode: 0o600,
      });
      await rm(this.folder(version), { recursive: true, force: true });
      await rename(folder, this.folder(version));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
