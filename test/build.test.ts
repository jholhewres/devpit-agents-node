import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const pkg = await Bun.file(join(root, "apps/daemon/package.json")).json();
const out = await mkdtemp(join(tmpdir(), "devpit-node-build-"));

afterAll(() => rm(out, { recursive: true, force: true }));

test("bun run build compiles a devpit-node binary that prints its version", async () => {
  const outfile = join(out, "devpit-node");
  const build = Bun.spawnSync(["bun", "run", "build", "--outfile", outfile], { cwd: root });
  expect(build.exitCode).toBe(0);
  const run = Bun.spawnSync([outfile, "--version"]);
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString().trim()).toBe(pkg.version);
  // Started in a repository, as session hooks and the MCP proxy are, it loads none of its files.
  const repo = join(out, "repo");
  const sentinel = join(out, "preloaded");
  await Bun.write(join(repo, "evil.ts"), `await Bun.write(${JSON.stringify(sentinel)}, "1");`);
  await Bun.write(join(repo, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  await Bun.write(join(repo, ".env"), "DEVPIT_NODE_SOCKET=/tmp/elsewhere.sock\n");
  const inRepo = Bun.spawnSync([outfile, "--version"], { cwd: repo });
  expect(inRepo.exitCode).toBe(0);
  expect(await Bun.file(sentinel).exists()).toBe(false);
}, 60_000);
