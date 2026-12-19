// Builds a release's files into dist/release: `bun run release [--targets linux-x64,linux-arm64] [--out DIR]`.
// The binaries, VERSION, SHA256SUMS and the installers, as `devpit-node update` and install/node.sh read them,
// and the protocol as a package, for the cloud to pin by the release's address.
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    targets: { type: "string", default: "linux-x64,linux-arm64" },
    out: { type: "string" },
    /** In place of package.json's, to test an update. */
    version: { type: "string", default: pkg.version },
  },
});
const root = new URL("../../../", import.meta.url).pathname;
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
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
  files.push(file);
}
// Each binary has its source maps inside: the copies beside it are no part of a release.
for (const file of await readdir(out)) if (file.endsWith(".map")) await rm(join(out, file));
// node.sh is also install.sh, the name its one-line command asks for; windows.ps1 runs node.sh.
for (const [from, file] of [
  ["node.sh", "node.sh"],
  ["node.sh", "install.sh"],
  ["windows.ps1", "windows.ps1"],
] as const) {
  await copyFile(join(root, "install", from), join(out, file));
  await chmod(join(out, file), 0o755);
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
await writeFile(join(out, "SHA256SUMS"), `${sums.join("\n")}\n`);
console.log(`devpit-node ${values.version}: ${out}`);
