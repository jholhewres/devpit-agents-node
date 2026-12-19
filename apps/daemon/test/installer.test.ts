import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RELEASE } from "../src/signature.ts";
import { newKey, sign } from "./sign.ts";

const published = await Bun.file(new URL("../../../install/node.sh", import.meta.url)).text();
const asset = `devpit-node-${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const LATEST = "https://github.com/jholhewres/devpit-agents-node/releases/latest/download";

let script: string;
let key: string;
let dir: string;
let home: string;
let root: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-installer-"));
  home = join(dir, "home");
  const made = await newKey(dir);
  key = made.file;
  script = published.replace(/^RELEASE_KEYS=.*$/m, `RELEASE_KEYS="${made.key}"`);
  root = join(home, ".local/share/devpit-node");
  await mkdir(join(dir, "bin"));
  await mkdir(join(dir, "release"));
  await mkdir(home);
  // Answers for GitHub with the files of `release`, and says what it was asked for.
  await tool(
    "curl",
    `for a; do case "$prev" in -o) to=$a ;; esac; prev=$a; done
echo "$a" >> '${dir}/asked'
cp '${dir}/release/'"\${a##*/}" "$to"`,
  );
  await tool("gh", `touch '${dir}/gh-ran'; exit 1`);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const tool = (name: string, body: string) =>
  writeFile(join(dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

async function release(version: string, binary = `#!/bin/sh\necho ${version}\n`) {
  const sum = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const sums = `${sum(`#!/bin/sh\necho ${version}\n`)}  ${asset}\n${sum(`${version}\n`)}  VERSION\n`;
  await writeFile(join(dir, "release", "VERSION"), `${version}\n`);
  await writeFile(join(dir, "release", asset), binary);
  await writeFile(join(dir, "release", "SHA256SUMS"), sums);
  await writeFile(join(dir, "release", "SHA256SUMS.sig"), sign(key, RELEASE, sums));
}

/** What `curl ... | sh` runs: the script, or as much of it as came, on the shell's input. */
function piped(text = script, ...args: string[]) {
  const proc = Bun.spawnSync(["sh", "-s", "--", "--no-service", ...args], {
    stdin: Buffer.from(text),
    cwd: dir,
    env: { HOME: home, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

describe.if(process.getuid?.() !== 0)("the installer, piped", () => {
  test("it installs the latest release over https, with no login, and again over it", async () => {
    await release("1.2.3");
    for (const _ of [1, 2]) {
      const r = piped();
      expect(r.out).toContain("Installing devpit-node 1.2.3");
      expect(r.code).toBe(0);
    }
    await release("1.2.4");
    expect(piped().code).toBe(0);
    expect(await readlink(join(root, "current"))).toBe("versions/1.2.4");
    const run = Bun.spawnSync([join(home, ".local/bin/devpit-node"), "--version"]);
    expect(run.stdout.toString().trim()).toBe("1.2.4");
    await release("1.2.3");
    const older = piped();
    expect(older.code).toBe(1);
    expect(older.out).toContain("1.2.4 is installed and is newer");
    await release("1.2.10");
    expect(piped().code).toBe(0);
    const asked = new Set((await Bun.file(join(dir, "asked")).text()).trim().split("\n"));
    expect([...asked]).toEqual(
      ["VERSION", "SHA256SUMS", "SHA256SUMS.sig", asset].map((file) => `${LATEST}/${file}`),
    );
    expect(existsSync(join(dir, "gh-ran"))).toBe(false);
  });

  test("it takes the program of the system and the chip, an Apple one under Rosetta too", async () => {
    await release("1.2.3");
    const asks = async (os: string, machine: string, apple = "") => {
      await tool("uname", `[ "$1" = -s ] && echo ${os} || echo ${machine}`);
      await tool("sysctl", apple ? `echo ${apple}` : "exit 1");
      await rm(join(dir, "asked"), { force: true });
      piped();
      return (await Bun.file(join(dir, "asked")).text()).trim().split("\n").at(-1);
    };
    const of = (name: string) => `${LATEST}/devpit-node-${name}`;
    expect(await asks("Linux", "x86_64")).toBe(of("linux-x64"));
    expect(await asks("Linux", "aarch64")).toBe(of("linux-arm64"));
    expect(await asks("Darwin", "arm64", "1")).toBe(of("darwin-arm64"));
    expect(await asks("Darwin", "x86_64", "0")).toBe(of("darwin-x64"));
    expect(await asks("Darwin", "x86_64")).toBe(of("darwin-x64"));
    expect(await asks("Darwin", "x86_64", "1")).toBe(of("darwin-arm64"));
    await tool("uname", `[ "$1" = -s ] && echo FreeBSD || echo amd64`);
    expect(piped().out).toContain("for Linux and macOS");
  });

  test("it takes a release signed with the reserve key, and no more the key that was taken out", async () => {
    const reserve = await newKey(dir, "reserve");
    const [, first = ""] = /^RELEASE_KEYS="([^"]+)"$/m.exec(script) ?? [];
    const trusting = (keys: string) =>
      published.replace(/^RELEASE_KEYS=.*$/m, `RELEASE_KEYS="${keys}"`);
    await release("1.2.3");
    const sums = await Bun.file(join(dir, "release", "SHA256SUMS")).text();
    await writeFile(join(dir, "release", "SHA256SUMS.sig"), sign(reserve.file, RELEASE, sums));
    expect(piped(trusting(first)).code).toBe(1);
    expect(piped(trusting(`${first},${reserve.key}`)).code).toBe(0);
    await release("1.2.4");
    expect(piped(trusting(`${first},${reserve.key}`)).code).toBe(0);
    expect(piped(trusting(reserve.key)).code).toBe(1);
  });

  test("abuse case: a release that is not signed with the project's key installs nothing, unless it is a folder of one's own", async () => {
    await release("1.2.3");
    const refused = (r: { code: number; out: string }, why: string) => {
      expect(r.out).toContain(why);
      expect(r.code).toBe(1);
    };
    refused(piped(published), "signature is not the project's");
    const sums = join(dir, "release", "SHA256SUMS");
    const good = await Bun.file(sums).text();
    await writeFile(sums, `${good}${"0".repeat(64)}  other\n`);
    refused(piped(), "signature is not the project's");
    await writeFile(sums, good);
    await rm(`${sums}.sig`);
    refused(piped(), "could not get SHA256SUMS.sig");
    refused(piped(script, "--unsigned"), "only for --from a folder");
    refused(piped(script, "--unsigned", "--from", "https://x.example/r"), "only for --from");
    expect(await readdir(join(root, "versions")).catch(() => [])).toEqual([]);
    const own = piped(script, "--unsigned", "--from", join(dir, "release"));
    expect(own.out).toContain("Installed");
    expect(own.code).toBe(0);
  });

  test("abuse case: a download of it cut short, anywhere, runs nothing", async () => {
    await release("1.2.3");
    const lines = script.trimEnd().split("\n");
    const body = lines.indexOf("{") + 1;
    expect(body).toBeGreaterThan(0);
    for (let end = body; end < lines.length; end += 12) piped(lines.slice(0, end).join("\n"));
    expect(piped(lines.slice(0, -1).join("\n")).code).not.toBe(0);
    expect(existsSync(join(dir, "asked"))).toBe(false);
    expect(await readdir(home)).toEqual([]);
  });

  test("abuse case: a binary that does not match its checksum, or a release that is not there, installs nothing", async () => {
    await release("1.2.3", "#!/bin/sh\necho 1.2.3 # changed\n");
    const changed = piped();
    expect(changed.code).toBe(1);
    expect(changed.out).toContain("does not match its checksum");
    expect(await readdir(join(root, "versions"))).toEqual([]);
    await rm(join(dir, "release", "VERSION"));
    const missing = piped();
    expect(missing.code).toBe(1);
    expect(missing.out).toContain(`could not get VERSION from ${LATEST}`);
    expect(existsSync(join(dir, "gh-ran"))).toBe(false);
    expect(await readdir(root)).toEqual(["versions"]);
  });
});
