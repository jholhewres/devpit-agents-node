import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const main = new URL("../src/main.ts", import.meta.url).pathname;
let dir: string;
let home: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-attack-h3-"));
  home = join(dir, "node");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function cli(args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, main, ...args], {
    env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: join(dir, "empty") },
  });
  return `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
}

test("devflow h3: status and doctor name the credentials and allow-list files they refused to read", async () => {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const credentials = join(home, "credentials.json");
  const allowlist = join(home, "allowlist.json");
  await writeFile(
    credentials,
    JSON.stringify({
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: "ws://127.0.0.1:9/node",
      pairedAt: "2026-12-11T00:00:00.000Z",
    }),
    { mode: 0o600 },
  );
  await writeFile(allowlist, JSON.stringify({ folders: [join(dir, "work")] }), { mode: 0o600 });
  // Group-writable: another account could have changed them, so readJson refuses both.
  await chmod(credentials, 0o620);
  await chmod(allowlist, 0o620);
  const said = [cli(["status"]), cli(["doctor"])];
  const hidden = said.some(
    (text) => !text.includes("credentials.json") || !text.includes("allowlist.json"),
  );
  expect(
    hidden
      ? "devflow-hole h3: a refused credentials or allow-list file reads as unpaired or empty"
      : "ok",
  ).toBe("ok");
});
