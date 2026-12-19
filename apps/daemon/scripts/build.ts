// Compiles the devpit-node binary: `bun run build [--target bun-linux-x64] [--outfile path] [--version x.y.z] [--keys "ssh-ed25519 ..."]`.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    target: { type: "string" },
    outfile: { type: "string" },
    /** In place of package.json's, to test an update. */
    version: { type: "string" },
    /** In place of the project's, to test releases signed with a key of the test's own. */
    keys: { type: "string" },
  },
});

const root = fileURLToPath(new URL("../../../", import.meta.url));
const suffix = values.target ? `-${values.target.replace(/^bun-/, "")}` : "";
const outfile = values.outfile ?? `${root}dist/devpit-node${suffix}`;

const args = [
  process.execPath,
  "build",
  "--compile",
  "--minify",
  "--sourcemap",
  // What `main.ts` imports on demand stays apart: a hook loads only its own few files.
  "--splitting",
  "--format=esm",
  // The binary runs in operators' repositories (session hooks, the MCP proxy):
  // it never loads a .env or bunfig.toml from the folder it starts in.
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  `${root}apps/daemon/src/main.ts`,
];
if (values.version) args.push("--define", `BUILD_VERSION=${JSON.stringify(values.version)}`);
if (values.keys) args.push("--define", `BUILD_RELEASE_KEYS=${JSON.stringify(values.keys)}`);
if (values.target) args.push(`--target=${values.target}`);
args.push("--outfile", outfile);

const proc = Bun.spawnSync(args, { stdout: "inherit", stderr: "inherit" });
process.exitCode = proc.exitCode ?? 1;
