import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import {
  cloudEndpoint,
  DEFAULT_CLOUD_URL,
  loadCredentials,
  nodePaths,
  type PairingCode,
  pair,
  resolveCloud,
} from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

type PollAnswer = { status: number; body: unknown };

/** A fake cloud that serves the grant and answers polls from a script. */
function fakeCloud(grant: unknown, polls: PollAnswer[]) {
  const seen: { grants: unknown[]; polls: unknown[] } = { grants: [], polls: [] };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/api/node/grants") {
        seen.grants.push(await req.json());
        return Response.json(grant);
      }
      if (req.method === "POST" && url.pathname === "/api/node/grants/poll") {
        seen.polls.push(await req.json());
        const next = polls.shift() ?? { status: 200, body: { status: "pending" } };
        return Response.json(next.body, { status: next.status });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, seen, endpoint: cloudEndpoint(`ws://127.0.0.1:${server.port}/node`) };
}

const GRANT = {
  grantId: "g1",
  userCode: "WDJB-MJHT",
  verificationUri: "http://127.0.0.1:5173/pair",
  verificationUriComplete: "http://127.0.0.1:5173/pair?code=WDJB-MJHT",
  pollSecret: "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3",
  interval: 5,
  expiresIn: 600,
};
const TOKEN = "tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2";
const APPROVED = {
  status: 200,
  body: { status: "approved", nodeId: "n1", accountId: "acc1", token: TOKEN },
};

let home: Awaited<ReturnType<typeof tempHome>>;
let clock = 0;
const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
  clock += ms;
};

beforeEach(async () => {
  home = await tempHome();
  clock = 0;
  sleeps.length = 0;
});
afterEach(() => home.cleanup());

function options(endpoint: ReturnType<typeof cloudEndpoint>, codes: PairingCode[]) {
  return {
    endpoint,
    paths: nodePaths(home.home),
    name: "studio",
    version: "0.1.0",
    os: "linux" as const,
    arch: "x64" as const,
    onCode: (c: PairingCode) => codes.push(c),
    sleep,
    now: () => clock,
  };
}

describe("pair", () => {
  test("an approved grant stores credentials and key with mode 0600 and never shows the token", async () => {
    const cloud = fakeCloud(GRANT, [{ status: 200, body: { status: "pending" } }, APPROVED]);
    const codes: PairingCode[] = [];
    const result = await pair(options(cloud.endpoint, codes));
    cloud.server.stop(true);

    expect(result.ok).toBe(true);
    expect(codes).toEqual([
      {
        userCode: "WDJB-MJHT",
        verificationUri: GRANT.verificationUri,
        verificationUriComplete: GRANT.verificationUriComplete,
        expiresIn: 600,
      },
    ]);
    expect(JSON.stringify(codes)).not.toContain(GRANT.pollSecret);
    const paths = nodePaths(home.home);
    expect((await stat(paths.credentials)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.privateKey)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.home)).mode & 0o077).toBe(0);
    const saved = await loadCredentials(paths);
    expect(saved).toMatchObject({
      nodeId: "n1",
      accountId: "acc1",
      token: TOKEN,
      cloud: cloud.endpoint.ws,
    });
    expect(cloud.seen.grants[0]).toMatchObject({
      protocol: "1.0",
      name: "studio",
      os: "linux",
      arch: "x64",
    });
    expect(cloud.seen.polls).toEqual([
      { grantId: "g1", pollSecret: GRANT.pollSecret },
      { grantId: "g1", pollSecret: GRANT.pollSecret },
    ]);
    expect(sleeps).toEqual([5000, 5000]);
  });

  test("a denied grant fails with a clear message and stores nothing", async () => {
    const cloud = fakeCloud(GRANT, [{ status: 200, body: { status: "denied" } }]);
    const result = await pair(options(cloud.endpoint, []));
    cloud.server.stop(true);
    expect(result).toEqual({
      ok: false,
      reason: "denied",
      message: "The pairing was denied on the web.",
    });
    expect(await loadCredentials(nodePaths(home.home))).toBeUndefined();
    expect(await Bun.file(nodePaths(home.home).privateKey).exists()).toBe(false);
  });

  test("a grant nobody approves expires and stores nothing", async () => {
    const cloud = fakeCloud({ ...GRANT, expiresIn: 30, interval: 10 }, []);
    const result = await pair(options(cloud.endpoint, []));
    cloud.server.stop(true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
    expect(await loadCredentials(nodePaths(home.home))).toBeUndefined();
  });

  test("slow_down raises the polling interval", async () => {
    const cloud = fakeCloud(GRANT, [
      { status: 200, body: { status: "slow_down", interval: 12 } },
      APPROVED,
    ]);
    await pair(options(cloud.endpoint, []));
    cloud.server.stop(true);
    expect(sleeps).toEqual([5000, 12000]);
  });
});

describe("abuse cases", () => {
  test("a grant answer with an unexpected shape is refused and nothing is written", async () => {
    const cloud = fakeCloud({ ...GRANT, userCode: "../../x" }, []);
    const result = await pair(options(cloud.endpoint, []));
    cloud.server.stop(true);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("invalid_response");
    expect(await Bun.file(nodePaths(home.home).credentials).exists()).toBe(false);
  });

  test("a poll answer with an unexpected shape is refused and nothing is written", async () => {
    const cloud = fakeCloud(GRANT, [
      {
        status: 200,
        body: { status: "approved", nodeId: "../n", accountId: "a", token: TOKEN },
      },
    ]);
    const result = await pair(options(cloud.endpoint, []));
    cloud.server.stop(true);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("invalid_response");
      expect(result.message).not.toContain("SECRET");
    }
    expect(await Bun.file(nodePaths(home.home).credentials).exists()).toBe(false);
  });

  test("plain ws/http to a non-loopback host is refused", () => {
    expect(() => cloudEndpoint("ws://agents.devpit.app/node")).toThrow(/unencrypted/);
    expect(() => cloudEndpoint("http://10.0.0.5:8787")).toThrow(/unencrypted/);
    expect(() => cloudEndpoint("wss://user:pw@agents.devpit.app/node")).toThrow(/credentials/);
    expect(() => cloudEndpoint("file:///etc/passwd")).toThrow(/scheme/);
  });
});

describe("cloud URL", () => {
  test("precedence is flag > DEVPIT_NODE_CLOUD > config > local default", () => {
    const env = { DEVPIT_NODE_CLOUD: "ws://127.0.0.1:9000/node" };
    const config = { cloud: "wss://agents.devpit.app/node" };
    expect(resolveCloud("ws://localhost:7000", env, config).ws).toBe("ws://localhost:7000/node");
    expect(resolveCloud(undefined, env, config).ws).toBe("ws://127.0.0.1:9000/node");
    expect(resolveCloud(undefined, {}, config).ws).toBe("wss://agents.devpit.app/node");
    expect(resolveCloud(undefined, {}, {}).ws).toBe(DEFAULT_CLOUD_URL);
  });

  test("the HTTP base is derived from the WebSocket URL", () => {
    expect(cloudEndpoint("ws://127.0.0.1:8787/node")).toEqual({
      ws: "ws://127.0.0.1:8787/node",
      http: "http://127.0.0.1:8787",
    });
    expect(cloudEndpoint("https://agents.devpit.app")).toEqual({
      ws: "wss://agents.devpit.app/node",
      http: "https://agents.devpit.app",
    });
  });
});
