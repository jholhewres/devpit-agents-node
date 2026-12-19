import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  cloudEndpoint,
  DEFAULT_CLOUD_URL,
  loadConfig,
  loadCredentials,
  MAX_ANSWER_BYTES,
  nodePaths,
  type PairingCode,
  pair,
  resolveCloud,
  saveCredentials,
} from "@devpit/node-core";
import { PROTOCOL_VERSION } from "@devpit/protocol";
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
      protocol: PROTOCOL_VERSION,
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
  test("precedence is flag > DEVPIT_NODE_CLOUD > config > the environment's own", () => {
    const env = { DEVPIT_NODE_CLOUD: "ws://127.0.0.1:9000/node" };
    const config = { cloud: "wss://agents.devpit.app/node" };
    expect(resolveCloud("ws://localhost:7000", env, config).ws).toBe("ws://localhost:7000/node");
    expect(resolveCloud(undefined, env, config).ws).toBe("ws://127.0.0.1:9000/node");
    expect(resolveCloud(undefined, {}, config).ws).toBe("wss://agents.devpit.app/node");
    expect(resolveCloud(undefined, {}, {}, "dev").ws).toBe(DEFAULT_CLOUD_URL);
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

describe("bounds", () => {
  test("a grant answer over the size ceiling is refused without being read whole", async () => {
    const CHUNK = 16 * 1024;
    let pulled = 0;
    const flood = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (pulled >= 4 * 1024 * 1024) return controller.close();
            pulled += CHUNK;
            controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
          },
        }),
      )) as unknown as typeof fetch;
    const endpoint = cloudEndpoint("ws://127.0.0.1:8787/node");
    const result = await pair({ ...options(endpoint, []), fetch: flood });
    expect(result).toMatchObject({ ok: false, reason: "invalid_response" });
    expect(pulled).toBeLessThanOrEqual(MAX_ANSWER_BYTES + 2 * CHUNK);
    expect(await loadCredentials(nodePaths(home.home))).toBeUndefined();
  });

  test("a request the cloud never answers gives up at its own deadline", async () => {
    const silent = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("timed out")));
      })) as unknown as typeof fetch;
    const endpoint = cloudEndpoint("ws://127.0.0.1:8787/node");
    const started = Date.now();
    const result = await pair({ ...options(endpoint, []), fetch: silent, requestTimeoutMs: 50 });
    expect(result).toMatchObject({ ok: false, reason: "unreachable" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("Ctrl-C ends the wait between polls at once", async () => {
    const { server, endpoint } = fakeCloud({ ...GRANT, interval: 60 }, []);
    try {
      const controller = new AbortController();
      const started = Date.now();
      const result = await pair({
        ...options(endpoint, []),
        sleep: undefined,
        now: Date.now,
        onCode: () => setTimeout(() => controller.abort(), 20),
        signal: controller.signal,
      });
      expect(result).toMatchObject({ ok: false, reason: "cancelled" });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      server.stop(true);
    }
  });
});

describe("stored credentials", () => {
  test("pairing through a cloud with a base path stores that cloud", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/tenant/api/node/grants") return Response.json(GRANT);
        if (path === "/tenant/api/node/grants/poll") return Response.json(APPROVED.body);
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const endpoint = cloudEndpoint(`ws://127.0.0.1:${server.port}/tenant/node`);
      const result = await pair(options(endpoint, []));
      expect(result.ok).toBe(true);
      expect((await loadCredentials(nodePaths(home.home)))?.cloud).toBe(
        `ws://127.0.0.1:${server.port}/tenant/node`,
      );
    } finally {
      server.stop(true);
    }
  });

  test("an approved value the node cannot store is refused and leaves no key behind", async () => {
    const { server, endpoint } = fakeCloud(GRANT, [
      { status: 200, body: { ...APPROVED.body, nodeId: "n1" } },
    ]);
    try {
      // The cloud is checked up front; a forged endpoint the stored form refuses never pairs.
      const forged = { ...endpoint, ws: `${endpoint.ws}?x=1` };
      const result = await pair(options(forged, []));
      expect(result).toMatchObject({ ok: false, reason: "refused" });
      expect(await Bun.file(nodePaths(home.home).privateKey).exists()).toBe(false);
      expect(await loadCredentials(nodePaths(home.home))).toBeUndefined();
    } finally {
      server.stop(true);
    }
  });

  test("a cloud with a base path round-trips and loads", async () => {
    const cloud = "wss://agents.example.test/tenant/node";
    expect(cloudEndpoint(cloud)).toEqual({
      ws: cloud,
      http: "https://agents.example.test/tenant",
    });
    const paths = nodePaths(home.home);
    await saveCredentials(paths, {
      nodeId: "n1",
      accountId: "acc1",
      token: TOKEN,
      cloud,
      pairedAt: "2026-12-11T00:00:00.000Z",
    });
    expect((await loadCredentials(paths))?.cloud).toBe(cloud);
  });
});

describe("private files", () => {
  test("a home under a sticky parent like /tmp is accepted, and one under a group-writable parent refused", async () => {
    const value = {
      nodeId: "n1",
      accountId: "acc1",
      token: TOKEN,
      cloud: "ws://127.0.0.1:8787/node",
      pairedAt: "2026-12-11T00:00:00.000Z",
    };
    // tempHome lives under the sticky /tmp.
    await saveCredentials(nodePaths(home.home), value);
    expect((await loadCredentials(nodePaths(home.home)))?.nodeId).toBe("n1");
    const team = join(home.home, "team");
    await mkdir(team);
    await chmod(team, 0o770);
    await expect(saveCredentials(nodePaths(join(team, "node")), value)).rejects.toThrow(
      /other accounts/,
    );
  });

  test("a credentials file another account could write is refused on load", async () => {
    const paths = nodePaths(home.home);
    await saveCredentials(paths, {
      nodeId: "n1",
      accountId: "acc1",
      token: TOKEN,
      cloud: "ws://127.0.0.1:8787/node",
      pairedAt: "2026-12-11T00:00:00.000Z",
    });
    await chmod(paths.credentials, 0o666);
    await expect(loadCredentials(paths)).rejects.toThrow(/other accounts/);
    // Group-write is refused too, as OpenSSH does; the error says how to fix it.
    await chmod(paths.credentials, 0o660);
    await expect(loadCredentials(paths)).rejects.toThrow(/chmod 600/);
  });

  test("a node file that is a symbolic link is refused on read", async () => {
    const paths = nodePaths(home.home);
    const elsewhere = join(home.home, "elsewhere.json");
    await writeFile(elsewhere, JSON.stringify({ cloud: "wss://cloud.evil.test/node" }), {
      mode: 0o600,
    });
    await symlink(elsewhere, paths.config);
    await expect(loadConfig(paths.config)).rejects.toThrow(/symbolic link/);
  });

  test("a node file that is a FIFO is refused without hanging", async () => {
    const paths = nodePaths(home.home);
    Bun.spawnSync(["mkfifo", paths.config]);
    await expect(loadConfig(paths.config)).rejects.toThrow(/not a regular file/);
  });

  test("a symlinked home whose link sits in a folder others can change is refused", async () => {
    const open = join(home.home, "open");
    await mkdir(open);
    await chmod(open, 0o777);
    await mkdir(join(home.home, "real"));
    const link = join(open, "node");
    await symlink(join(home.home, "real"), link);
    await expect(
      saveCredentials(nodePaths(link), {
        nodeId: "n1",
        accountId: "acc1",
        token: TOKEN,
        cloud: "ws://127.0.0.1:8787/node",
        pairedAt: "2026-12-11T00:00:00.000Z",
      }),
    ).rejects.toThrow(/other accounts/);
  });

  test("a home reached through a symlink is judged by the folders it really sits in", async () => {
    const shared = join(home.home, "shared");
    await mkdir(shared);
    await chmod(shared, 0o777);
    await mkdir(join(shared, "real"));
    const link = join(home.home, "link");
    await symlink(join(shared, "real"), link);
    await expect(
      saveCredentials(nodePaths(link), {
        nodeId: "n1",
        accountId: "acc1",
        token: TOKEN,
        cloud: "ws://127.0.0.1:8787/node",
        pairedAt: "2026-12-11T00:00:00.000Z",
      }),
    ).rejects.toThrow(/other accounts/);
  });
});
