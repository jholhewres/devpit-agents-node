import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { exec } from "@devpit/node-core";
import { BINARY, type Layout } from "./install.ts";
import { RELEASE, signedFor } from "./signature.ts";

export const RELEASES = "https://github.com/jholhewres/devpit-agents-node/releases";
/** The project's latest release that has every system's program. */
const LATEST = `${RELEASES}/latest/download`;
/** Names the newest one out for Linux and Windows, which do not wait for the Mac's programs. */
const NEWEST = `${RELEASES}/download/newest`;
/** The last version that changed the desktop app's own window, which a node's update does not. */
export const APP_WINDOW = "0.9.0";

/** A release's small files, and the largest binary taken. */
const MAX_TEXT = 64 * 1024;
const MAX_BINARY = 400 * 1024 * 1024;
const DOWNLOAD_MS = 10 * 60 * 1000;

export const VERSION_PATTERN = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/;

/** Below zero when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => VERSION_PATTERN.exec(v)?.slice(1).map(Number) ?? []);
  for (let i = 0; i < 3; i++) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Where a release's files come from: each is fetched by name into a folder. */
export type Source = { name: string; get(file: string, to: string, max: number): Promise<void> };

function folderSource(dir: string): Source {
  return {
    name: dir,
    async get(file, to, max) {
      const from = join(dir, file);
      const { size } = await stat(from);
      if (size > max) throw new Error(`${file} is too large`);
      await copyFile(from, to);
    },
  };
}

/** GitHub's latest-release address takes two. */
const MAX_HOPS = 5;

/** Fetches following redirects one at a time, so no hop ever leaves https. */
export async function fetchHttps(url: string, doFetch: typeof fetch = fetch): Promise<Response> {
  const signal = AbortSignal.timeout(DOWNLOAD_MS);
  let at = url;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (!at.startsWith("https://")) throw new Error("redirected off https");
    const answer = await doFetch(at, { redirect: "manual", signal });
    const next = answer.headers.get("location");
    if (answer.status < 300 || answer.status >= 400 || !next) return answer;
    await answer.body?.cancel().catch(() => {});
    at = new URL(next, at).href;
  }
  throw new Error("too many redirects");
}

function webSource(address: string): Source {
  const url = URL.parse(address);
  if (url?.protocol !== "https:") throw new Error("Updates come over https or from a folder.");
  // Not repeated in the refusal: it would be printed, and the name goes to the update log.
  if (url.username || url.password || url.search || url.hash)
    throw new Error("An update's address is only a host and a path: no user, password or query.");
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return {
    name: base,
    async get(file, to, max) {
      const answer = await fetchHttps(`${base}/${file}`);
      if (!answer.ok || !answer.body) throw new Error(`${file}: the server said ${answer.status}`);
      const out = Bun.file(to).writer();
      let size = 0;
      try {
        for await (const chunk of answer.body) {
          size += chunk.byteLength;
          if (size > max) throw new Error(`${file} is too large`);
          out.write(chunk);
        }
      } finally {
        await out.end();
      }
    },
  };
}

/** Where a release comes from: the folder or address named, or the project's latest one. */
export function releaseSource(from?: string): Source {
  if (!from) return webSource(LATEST);
  return /^[a-z]+:\/\//i.test(from) ? webSource(from) : folderSource(resolve(from));
}

export function assetName(os: string, arch: string): string {
  return `devpit-node-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
}

/** The checksum SHA256SUMS gives for a file. */
export function checksumOf(sums: string, file: string): string | undefined {
  for (const line of sums.split("\n")) {
    const [, sum, name] = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trim()) ?? [];
    if (name === file) return sum;
  }
  return undefined;
}

async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Windows' antivirus holds a program that just ran for a moment. */
async function renamed(from: string, to: string): Promise<void> {
  for (let left = process.platform === "win32" ? 20 : 0; ; left--)
    try {
      return await rename(from, to);
    } catch (error) {
      if (!left) throw error;
      await Bun.sleep(250);
    }
}

export type Release = { version: string; source: Source };

/** How a release is checked: `unsigned` takes a folder of the operator's own build, by its checksums. */
export type Trust = { keys?: readonly string[]; unsigned?: boolean };

/** Why a release of no signature, or of another's, is not installed. */
async function signedSums(source: Source, scratch: string, trust: Trust): Promise<string> {
  // One still without the Mac's programs has the checksums of the others under a name of their own.
  let name = "SHA256SUMS";
  await source.get(name, join(scratch, name), MAX_TEXT).catch(async (error: Error) => {
    name = "SHA256SUMS-early";
    await source.get(name, join(scratch, name), MAX_TEXT).catch(() => {
      throw error;
    });
  });
  const file = join(scratch, name);
  const sums = await readFile(file, "utf8");
  if (trust.unsigned) return sums;
  await source.get(`${name}.sig`, `${file}.sig`, MAX_TEXT).catch((error: Error) => {
    throw new Error(`The release is not signed (${error.message}); nothing was installed.`);
  });
  const signature = await readFile(`${file}.sig`, "utf8");
  if (!signedFor(RELEASE, await readFile(file), signature, trust.keys))
    throw new Error("The release's signature is not the project's; nothing was installed.");
  return sums;
}

/** The release a source offers, by its version. */
export async function latestRelease(source: Source, scratch: string): Promise<Release> {
  const file = join(scratch, "VERSION");
  try {
    await source.get("VERSION", file, 64);
    const version = (await readFile(file, "utf8")).trim();
    if (!VERSION_PATTERN.test(version)) throw new Error("VERSION is not a version");
    return { version, source };
  } catch (error) {
    throw new Error(`No release found.\n  ${source.name}: ${(error as Error).message}`);
  }
}

/**
 * The project's newest release with a program for this system. A Mac takes the latest, which
 * is only named so once it has the Mac's; the others also look at the one still without them.
 */
export async function newestRelease(
  os: string,
  scratch: string,
  open: (address: string) => Source = webSource,
): Promise<Release> {
  const latest = latestRelease(open(LATEST), scratch);
  if (os === "darwin") return latest;
  const whole = await latest.catch((error: Error) => error);
  try {
    const { version } = await latestRelease(open(NEWEST), scratch);
    if (whole instanceof Error || compareVersions(version, whole.version) > 0) {
      const early = await latestRelease(open(`${RELEASES}/download/v${version}`), scratch);
      if (early.version === version) return early;
    }
  } catch {
    // No such name, or a release not there yet: the latest one is.
  }
  if (whole instanceof Error) throw whole;
  return whole;
}

/**
 * Downloads a release's binary beside the installed versions and puts it in
 * its own version folder, only once the checksums are signed with the project's
 * key and match it and its version, and it runs and says that version. Nothing
 * in use is touched.
 */
export async function stage(
  layout: Layout,
  release: Release,
  asset: string,
  trust: Trust = {},
): Promise<void> {
  const { version, source } = release;
  await mkdir(layout.versions, { recursive: true });
  const scratch = await mkdtemp(join(layout.root, ".staging-"));
  try {
    const sums = await signedSums(source, scratch, trust);
    const want = checksumOf(sums, asset);
    if (!want) throw new Error(`The release has no checksum for ${asset}.`);
    // An older release, signed as it was, is not passed off as another version.
    const named = createHash("sha256").update(`${version}\n`).digest("hex");
    if (checksumOf(sums, "VERSION") !== named)
      throw new Error("VERSION does not match its checksum; nothing was installed.");
    const to = join(layout.versions, version);
    // Got before, and waiting for the node to have nothing to do.
    if ((await sha256(join(to, BINARY)).catch(() => undefined)) === want) return;
    const folder = join(scratch, "version");
    const binary = join(folder, BINARY);
    await mkdir(folder);
    await source.get(asset, binary, MAX_BINARY);
    if ((await sha256(binary)) !== want)
      throw new Error(`${asset} does not match its checksum; nothing was installed.`);
    await chmod(folder, 0o755);
    await chmod(binary, 0o755);
    const said = await exec([binary, "--version"], { timeoutMs: 20_000 });
    if (said.code !== 0 || said.stdout.trim() !== version)
      throw new Error(`The new binary does not run here as ${version}; nothing was installed.`);
    // The same version again (--force): what was there is replaced whole.
    await rm(to, { recursive: true, force: true });
    await renamed(folder, to);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
