import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { exec } from "@devpit/node-core";
import { BINARY, type Layout } from "./install.ts";

/** The repository whose releases carry the node. */
const REPO = "jholhewres/devpit-agents-node";
const LATEST = `https://github.com/${REPO}/releases/latest/download`;

/** A release's small files, and the largest binary taken. */
const MAX_TEXT = 64 * 1024;
const MAX_BINARY = 400 * 1024 * 1024;
const DOWNLOAD_MS = 10 * 60 * 1000;

const VERSION = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/;

/** Below zero when `a` is older than `b`. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => VERSION.exec(v)?.slice(1).map(Number) ?? []);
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

/** The GitHub CLI's own login, for as long as the repository is private. */
function ghSource(gh: string, env: Record<string, string | undefined>): Source {
  return {
    name: `github.com/${REPO}`,
    async get(file, to) {
      const args = [
        "release",
        "download",
        "--repo",
        REPO,
        "--pattern",
        file,
        "--output",
        to,
        "--clobber",
      ];
      const got = await exec([gh, ...args], { env, timeoutMs: DOWNLOAD_MS });
      if (got.code !== 0) throw new Error(got.stderr.trim().slice(0, 300) || "gh failed");
    },
  };
}

/** The sources to try, in order: the one named, or the project's latest release. */
export function releaseSources(
  from: string | undefined,
  env: Record<string, string | undefined>,
): Source[] {
  if (from) return [/^[a-z]+:\/\//i.test(from) ? webSource(from) : folderSource(resolve(from))];
  const gh = Bun.which("gh", { PATH: env.PATH ?? "" });
  return [webSource(LATEST), ...(gh ? [ghSource(gh, env)] : [])];
}

export function assetName(os: string, arch: string): string {
  return `devpit-node-${os}-${arch}`;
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

export type Release = { version: string; source: Source };

/** The version the first source that answers offers. */
export async function latestRelease(sources: Source[], scratch: string): Promise<Release> {
  const failed: string[] = [];
  for (const source of sources) {
    const file = join(scratch, "VERSION");
    try {
      await source.get("VERSION", file, 64);
      const version = (await readFile(file, "utf8")).trim();
      if (!VERSION.test(version)) throw new Error("VERSION is not a version");
      return { version, source };
    } catch (error) {
      failed.push(`${source.name}: ${(error as Error).message}`);
    }
  }
  throw new Error(`No release found.\n  ${failed.join("\n  ")}`);
}

/**
 * Downloads a release's binary beside the installed versions and puts it in
 * its own version folder, only once its checksum matches and it runs and says
 * the version it should. Nothing in use is touched.
 */
export async function stage(layout: Layout, release: Release, asset: string): Promise<void> {
  const { version, source } = release;
  await mkdir(layout.versions, { recursive: true });
  const scratch = await mkdtemp(join(layout.root, ".staging-"));
  try {
    await source.get("SHA256SUMS", join(scratch, "SHA256SUMS"), MAX_TEXT);
    const want = checksumOf(await readFile(join(scratch, "SHA256SUMS"), "utf8"), asset);
    if (!want) throw new Error(`The release has no checksum for ${asset}.`);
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
    const to = join(layout.versions, version);
    // The same version again (--force): what was there is replaced whole.
    await rm(to, { recursive: true, force: true });
    await rename(folder, to);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
