import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const main = new URL("../src/main.ts", import.meta.url).pathname;
const TOKEN = "tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2";
let home: string;
let server: ReturnType<typeof Bun.serve>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "devpit-node-pair-"));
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
      return Response.json({
        status: "approved",
        nodeId: "n1",
        accountId: "acc1",
        token: TOKEN,
      });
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
  expect(stdout + stderr).not.toContain("SECRET");
  expect(stdout + stderr).not.toContain("q8Yk3l2Vw9sX0aB4");
  expect((await stat(join(home, "credentials.json"))).mode & 0o777).toBe(0o600);
});

test("devpit-node pair refuses an unencrypted non-loopback cloud", async () => {
  const proc = Bun.spawnSync(["bun", main, "pair", "--cloud", "ws://example.com/node"], {
    env: { ...process.env, DEVPIT_NODE_HOME: home },
  });
  expect(proc.exitCode).toBe(1);
  expect(proc.stderr.toString()).toContain("unencrypted");
});
