import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePrivateFile } from "@devpit/node-core";

const main = new URL("../src/main.ts", import.meta.url).pathname;
const TOKEN = "tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2";
let home: string;
let server: ReturnType<typeof Bun.serve>;
let poll: Record<string, unknown>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "devpit-node-pair-"));
  poll = { status: "approved", nodeId: "n1", accountId: "acc1", token: TOKEN };
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/node/grants") {
        return Response.json({
          grantId: "g1",
          userCode: "WDJB-MJHT",
          verificationUri: "http://127.0.0.1:5173/pair",
          pollSecret: "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3",
          interval: 1,
          expiresIn: 60,
        });
      }
      return Response.json(poll);
    },
  });
});
afterEach(async () => {
  server.stop(true);
  await rm(home, { recursive: true, force: true });
});

test("devpit-node pair prints the code, stores 0600 credentials and never prints the token", async () => {
  const proc = Bun.spawn(
    ["bun", main, "pair", "--cloud", `ws://127.0.0.1:${server.port}/node`, "--name", "studio"],
    {
      env: { ...process.env, DEVPIT_NODE_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code).toBe(0);
  expect(stdout).toContain("WDJB-MJHT");
  expect(stdout).toContain("http://127.0.0.1:5173/pair");
  expect(stdout).toContain("Paired as node n1");
  expect((await Bun.file(join(home, "settings.json")).json()).name).toBe("studio");
  expect(stdout + stderr).not.toContain("SECRET");
  expect(stdout + stderr).not.toContain("q8Yk3l2Vw9sX0aB4");
  expect((await stat(join(home, "credentials.json"))).mode & 0o777).toBe(0o600);
});

test("devpit-node pair refuses an unencrypted non-loopback cloud", async () => {
  const proc = Bun.spawnSync([process.execPath, main, "pair", "--cloud", "ws://example.com/node"], {
    env: { ...process.env, DEVPIT_NODE_HOME: home },
  });
  expect(proc.exitCode).toBe(1);
  expect(proc.stderr.toString()).toContain("unencrypted");
});

async function pairCli(args: string[], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn(["bun", main, "pair", ...args], {
    env: { ...process.env, DEVPIT_NODE_CLOUD: undefined, DEVPIT_NODE_HOME: home, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const cloudFlag = () => ["--cloud", `ws://127.0.0.1:${server.port}/node`];

test("a denied grant exits non-zero with a clear message and stores nothing", async () => {
  poll = { status: "denied" };
  const r = await pairCli(cloudFlag());
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("The pairing was denied on the web.");
  expect(await Bun.file(join(home, "credentials.json")).exists()).toBe(false);
  expect(await Bun.file(join(home, "node-key.pem")).exists()).toBe(false);
});

test("an expired grant exits non-zero with a clear message and stores nothing", async () => {
  poll = { status: "expired" };
  const r = await pairCli(cloudFlag());
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("The pairing code expired before it was approved.");
  expect(await Bun.file(join(home, "credentials.json")).exists()).toBe(false);
});

test("pair with no cloud named refuses the implicit local default and says how to name it", async () => {
  const r = await pairCli(["--env", "dev"]);
  expect(r.code).toBe(1);
  expect(r.stderr).toContain("devpit-node --env dev pair --cloud ws://127.0.0.1:8787/node");
  expect(await Bun.file(join(home, "credentials.json")).exists()).toBe(false);
});

test("pair --force pairs again over a credentials file that no longer loads", async () => {
  await Bun.write(join(home, "credentials.json"), "{not json");
  const refused = await pairCli(cloudFlag());
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("Use --force to pair this node again.");
  const forced = await pairCli([...cloudFlag(), "--force"]);
  expect(forced.code).toBe(0);
  expect(forced.stdout).toContain("Paired as node n1");
  expect(forced.stderr).toContain("its credentials file could not be read");
});

test("a token that pairing again could not revoke is said, and the pairing stands", async () => {
  expect((await pairCli(cloudFlag())).code).toBe(0);
  // This cloud answers a revoke with a 200 that says nothing of it.
  const again = await pairCli([...cloudFlag(), "--force"]);
  expect(again.code).toBe(0);
  expect(again.stdout).toContain("Paired as node n1");
  expect(again.stderr).toContain("(node n1) was not revoked: the cloud answered 200");
  expect(again.stdout + again.stderr).not.toContain(TOKEN);
});

test("a command that finds the token open to other accounts says so, and closes it", async () => {
  expect((await pairCli(cloudFlag())).code).toBe(0);
  const file = join(home, "credentials.json");
  await chmod(file, 0o644);
  const status = () =>
    Bun.spawnSync([process.execPath, main, "status"], {
      env: { ...process.env, DEVPIT_NODE_HOME: home },
    }).stderr.toString();
  const said = status();
  expect(said).toContain(`${file}: other accounts on this computer could read this file`);
  expect(said).toContain("pair again with --force");
  expect(said).not.toContain(TOKEN);
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(status()).not.toContain("could read this file");
});

test("pairing starts the settings over, and keeps the computer's name", async () => {
  const settings = join(home, "settings.json");
  const old = { version: 9007199254740991, name: "desk", limits: { maxSessions: 1 } };
  await writePrivateFile(settings, JSON.stringify(old));
  expect((await pairCli(cloudFlag())).code).toBe(0);
  const kept = await Bun.file(settings).json();
  expect(kept).toMatchObject({ version: 0, name: "desk" });
  expect(kept.nodeId).toBeString();
  expect(kept.limits).toBeUndefined();
});
