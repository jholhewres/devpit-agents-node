import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = await Bun.file(new URL("../../../install/node.sh", import.meta.url)).text();
const asset = `devpit-node-linux-${process.arch === "arm64" ? "arm64" : "x64"}`;
const LATEST = "https://github.com/jholhewres/devpit-agents-node/releases/latest/download";

let dir: string;
let home: string;
let root: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-installer-"));
  home = join(dir, "home");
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
  const sum = new Bun.CryptoHasher("sha256").update(`#!/bin/sh\necho ${version}\n`).digest("hex");
  await writeFile(join(dir, "release", "VERSION"), `${version}\n`);
  await writeFile(join(dir, "release", asset), binary);
  await writeFile(join(dir, "release", "SHA256SUMS"), `${sum}  ${asset}\n`);
}

/** What `curl ... | sh` runs: the script, or as much of it as came, on the shell's input. */
function piped(text = script) {
  const proc = Bun.spawnSync(["sh", "-s", "--", "--no-service"], {
    stdin: Buffer.from(text),
    cwd: dir,
    env: { HOME: home, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: proc.exitCode, out: proc.stdout.toString() + proc.stderr.toString() };
}

describe.if(process.platform === "linux" && process.getuid?.() !== 0)(
  "the installer, piped",
  () => {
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
      const asked = new Set((await Bun.file(join(dir, "asked")).text()).trim().split("\n"));
      expect([...asked]).toEqual(
        ["VERSION", "SHA256SUMS", asset].map((file) => `${LATEST}/${file}`),
      );
      expect(existsSync(join(dir, "gh-ran"))).toBe(false);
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
  },
);
