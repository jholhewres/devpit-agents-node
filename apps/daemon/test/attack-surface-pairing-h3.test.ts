import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const main = new URL("../src/main.ts", import.meta.url).pathname;

test("surface-pairing-h3: pairing again gives up the token it replaces", async () => {
  const home = await mkdtemp(join(tmpdir(), "devpit-attack-h3-"));
  const tokenOf = (n: number) => `tok_${n}_${"a".repeat(40)}`;
  const revoked: string[] = [];
  let grants = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/node/grants") {
        grants++;
        return Response.json({
          grantId: `g${grants}`,
          userCode: "WDJB-MJHT",
          verificationUri: "http://127.0.0.1:5173/pair",
          pollSecret: "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3",
          interval: 1,
          expiresIn: 60,
        });
      }
      if (path === "/api/node/revoke") {
        revoked.push(req.headers.get("authorization") ?? "");
        return new Response(null, { status: 204 });
      }
      return Response.json({
        status: "approved",
        nodeId: `n${grants}`,
        accountId: "acc1",
        token: tokenOf(grants),
      });
    },
  });
  const pair = (...more: string[]) =>
    Bun.spawn(
      [process.execPath, main, "pair", "--cloud", `ws://127.0.0.1:${server.port}/node`, ...more],
      {
        env: {
          ...process.env,
          DEVPIT_AGENTS_ENV: undefined,
          DEVPIT_NODE_CLOUD: undefined,
          DEVPIT_NODE_HOME: home,
        },
        stdout: "ignore",
        stderr: "ignore",
      },
    ).exited;
  try {
    expect(await pair()).toBe(0);
    expect(await pair("--force")).toBe(0);
    expect(
      revoked.includes(`Bearer ${tokenOf(1)}`),
      "devflow-hole h3: the replaced node token was never revoked",
    ).toBe(true);
  } finally {
    server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}, 20_000);
