// Gets what `electrobun build` runs and packs, and takes only the very files named here, into
// $HUTCH_HOME: `bun run tools`. After it, the build asks nothing of the network.
// With another version of Electrobun, set both digests to what this says it got.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const version = pkg.devDependencies.electrobun;
/** Its command, as published with that version. */
const HUTCH = "c2bc90ba6edcec1ecd067eaa82f53c907142a5b2dc9d8fb457d6ff7735c77e9e";
/** What the command gets by itself: Electrobun's own files and the Bun that runs the app. */
const PARTS = "c8701e07361ef8feee6c2bf8a9c253c7e9cd16c55654a7a77c3e8d0130d7a58e";

if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Linux x64 only");
const home = process.env.HUTCH_HOME;
if (!home) throw new Error("HUTCH_HOME says where they go");
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
function same(what: string, got: string, wanted: string): void {
  if (got !== wanted) throw new Error(`${what} is not the one known here: ${got}`);
}

const url = `https://github.com/blackboardsh/electrobun/releases/download/v${version}/electrobun-hutch-linux-x64.tar.gz`;
const got = await fetch(url);
if (!got.ok) throw new Error(`${url}: ${got.status}`);
const archive = await got.bytes();
same("Electrobun's command", sha256(archive), HUTCH);

await rm(home, { recursive: true, force: true });
await mkdir(join(home, "command"), { recursive: true });
const dir = await mkdtemp(join(tmpdir(), "devpit-tools-"));
try {
  await Bun.write(join(dir, "hutch.tar.gz"), archive);
  const tar = ["tar", "-xzf", join(dir, "hutch.tar.gz"), "-C", join(home, "command")];
  if (!Bun.spawnSync([...tar, "--strip-components=1"], { stderr: "inherit" }).success)
    throw new Error("tar failed");
} finally {
  await rm(dir, { recursive: true, force: true });
}
const hutch = join(home, "command", "bin", "hutch");
const sync = Bun.spawnSync([hutch, "electrobun", "sync", "--env=stable"], {
  cwd: join(import.meta.dir, ".."),
  stdout: "inherit",
  stderr: "inherit",
});
if (!sync.success) throw new Error("Electrobun's files did not come");

const files: string[] = [];
for (const part of ["releases", "toolchains"])
  for (const entry of await readdir(join(home, part), { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error(`${entry.name} is no plain file`);
    const file = join(entry.parentPath, entry.name);
    // Its locks are empty files, not always there.
    if (entry.name.endsWith(".lock") && (await stat(file)).size === 0) continue;
    files.push(file);
  }
const lines: string[] = [];
for (const file of files.sort())
  lines.push(`${sha256(await Bun.file(file).bytes())}  ${file.slice(home.length + 1)}`);
same("What Electrobun got", sha256(lines.join("\n")), PARTS);
console.log(`Electrobun ${version}: ${files.length} files, as known`);
