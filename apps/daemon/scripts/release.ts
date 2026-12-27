// Builds a release's files into dist/release: `bun run release [--targets linux-x64,linux-arm64] [--out DIR] [--sign KEYFILE]`.
// The binaries, VERSION, SHA256SUMS and the installers, as `devpit-node update` and install/node.sh read them,
// and the protocol as a package, for the cloud to pin by the release's address.
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { RELEASE } from "../src/signature.ts";

const mac = process.platform === "darwin";
const TARGETS = ["linux-x64", "linux-arm64", ...(mac ? ["darwin-x64", "darwin-arm64"] : [])];
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    targets: { type: "string", default: TARGETS.join(",") },
    out: { type: "string" },
    /** In place of package.json's, to test an update. */
    version: { type: "string", default: pkg.version },
    /** Folders of files made elsewhere, as Windows' are: part of the release as they are. */
    with: { type: "string", multiple: true, default: [] },
    /** The programs alone, for a release that is out already without them. */
    programs: { type: "boolean", default: false },
    /** The checksums' name: SHA256SUMS-early in one still without the Mac's programs. */
    sums: { type: "string", default: "SHA256SUMS" },
    /** Signs the checksums; CI does it apart, where no dependency's code ran (release.yml). */
    sign: { type: "string" },
    /** In place of the project's keys, in the binaries and the installer (build.ts). */
    keys: { type: "string" },
  },
});
const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = resolve(values.out ?? join(root, "dist", "release"));
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const files: string[] = [];
for (const target of values.targets.split(",")) {
  const file = `devpit-node-${target}`;
  const build = Bun.spawnSync(
    [
      process.execPath,
      join(root, "apps/daemon/scripts/build.ts"),
      "--target",
      `bun-${target}`,
      "--outfile",
      join(out, file),
      "--version",
      values.version,
      ...(values.keys ? ["--keys", values.keys] : []),
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
  if (target.startsWith("darwin")) {
    // macOS ends a program whose signature is not its own, and only a Mac can sign it again.
    if (!mac) throw new Error(`${target} is released from a Mac only`);
    const sign = ["codesign", "--force", "--sign", "-", join(out, file)];
    const signed = Bun.spawnSync(sign, { stdout: "inherit", stderr: "inherit" });
    if (signed.exitCode !== 0) process.exit(signed.exitCode ?? 1);
  }
  files.push(file);
}
// Each binary has its source maps inside: the copies beside it are no part of a release.
for (const file of await readdir(out)) if (file.endsWith(".map")) await rm(join(out, file));
if (values.programs) process.exit(0);
// node.sh is also install.sh, the name its one-line command asks for; windows.ps1 runs node.sh.
for (const [from, file] of [
  ["node.sh", "node.sh"],
  ["node.sh", "install.sh"],
  ["windows.ps1", "windows.ps1"],
] as const) {
  await copyFile(join(root, "install", from), join(out, file));
  if (values.keys) {
    const script = await Bun.file(join(out, file)).text();
    const keys = `RELEASE_KEYS="${values.keys}"`;
    await writeFile(join(out, file), script.replace(/^RELEASE_KEYS=.*$/m, keys));
  }
  await chmod(join(out, file), 0o755);
  files.push(file);
}
for (const folder of values.with)
  for (const file of await readdir(folder)) {
    // Made apart, it may only add: in the place of another, it would be signed as that one.
    if ([...files, "devpit-protocol.tgz", "VERSION", values.sums].includes(file))
      throw new Error(`${folder} has a ${file} of its own`);
    await copyFile(join(folder, file), join(out, file));
    files.push(file);
  }
const pack = Bun.spawnSync(
  [
    process.execPath,
    "pm",
    "pack",
    "--ignore-scripts",
    "--filename",
    join(out, "devpit-protocol.tgz"),
  ],
  { cwd: join(root, "packages/protocol"), stdout: "inherit", stderr: "inherit" },
);
if (pack.exitCode !== 0) process.exit(pack.exitCode ?? 1);
files.push("devpit-protocol.tgz");
await writeFile(join(out, "VERSION"), `${values.version}\n`);
files.push("VERSION");
const sums: string[] = [];
for (const file of files) {
  const hash = createHash("sha256").update(await Bun.file(join(out, file)).bytes());
  sums.push(`${hash.digest("hex")}  ${file}`);
}
await writeFile(join(out, values.sums), `${sums.join("\n")}\n`);
if (values.sign) {
  const sign = ["ssh-keygen", "-Y", "sign", "-q", "-f", resolve(values.sign), "-n", RELEASE];
  const signed = Bun.spawnSync([...sign, join(out, values.sums)], { stderr: "inherit" });
  if (signed.exitCode !== 0) process.exit(signed.exitCode ?? 1);
}
console.log(`devpit-node ${values.version}: ${out}`);
