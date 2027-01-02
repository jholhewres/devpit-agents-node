import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { actionWanted, serviceCall, serviceHeader, serviceHost, TOOLS } from "@devpit/protocol";
import type { Permit, WantedCall } from "../src/approvals.ts";
import type { ProcessIdentity } from "../src/mcp/server.ts";
import { ServiceCalls } from "../src/services/calls.ts";
import { hideKey } from "../src/services/hide.ts";
import { readsOnly } from "../src/services/reads.ts";
import { FREE_WRITES, ServiceKeys } from "../src/services/store.ts";
import { fakeService, type Seen } from "./fake-service.ts";
import { tempHome } from "./helpers.ts";

const KEY = "made-up-key-1234567890";
const HOST = "api.example.com";

describe("what an agent may ask of a service", () => {
  test.each([
    "evil.com/",
    "a@evil.com",
    "api.example.com:8443",
    "api.example.com.",
    "API.example.com",
    "127.0.0.1",
    "0x7f.1",
    "localhost",
    "exämple.com",
    "[::1]",
  ])("abuse case: %s is not a host", (host) => {
    expect(serviceHost.safeParse(host).success).toBe(false);
  });
  test.each([
    "//evil.com/x",
    "/\\evil.com",
    "@evil.com/",
    ".evil.com/",
    "/a/../b",
    "/a/%2e%2e/b",
    "/a%2fb",
    "/a?b=c",
    "/a#b",
    "/a\r\nX: y",
    "/a b",
  ])("abuse case: %j is not a path", (path) => {
    expect(serviceCall.safeParse({ method: "GET", path }).success).toBe(false);
  });
  test("abuse case: no other method, no override and no header of its own", () => {
    for (const method of ["TRACE", "CONNECT", "get"])
      expect(serviceCall.safeParse({ method, path: "/a" }).success).toBe(false);
    for (const name of ["_method", "X-HTTP-Method-Override", "method"])
      expect(
        serviceCall.safeParse({ method: "POST", path: "/a", query: { [name]: "DELETE" } }).success,
      ).toBe(false);
    expect(Object.keys(TOOLS.service_call.args.shape)).toEqual(["host", "calls"]);
    expect(Object.keys(serviceCall.shape)).toEqual(["method", "path", "query", "body"]);
  });
  test("abuse case: a key goes in no header that steers a request or ends in logs", () => {
    for (const name of ["Host", "cookie", "User-Agent", "X-Forwarded-For", "Content-Type", "a b"])
      expect(serviceHeader.safeParse(name).success).toBe(false);
    for (const name of ["X-API-Key", "PRIVATE-TOKEN", "Authorization", "apikey"])
      expect(serviceHeader.safeParse(name).success).toBe(true);
    const wanted = { kind: "service", host: HOST, agentId: "a", taskId: "t" };
    expect(actionWanted.safeParse(wanted).success).toBe(true);
    expect(actionWanted.safeParse({ ...wanted, taskId: undefined }).success).toBe(false);
  });
  test("a read has no word of a write", () => {
    const reads = (path: string, query?: Record<string, string>) =>
      readsOnly({ method: "GET", path, ...(query ? { query } : {}) });
    expect(reads("/v1/zones", { start: "10", q: "how to send it" })).toBe(true);
    expect(reads("/posts/1")).toBe(true);
    expect(reads("/api/chat.postMessage")).toBe(false);
    expect(reads("/v1/zones/1/delete")).toBe(false);
    expect(reads("/%64elete")).toBe(false);
    expect(reads("/v1", { action: "deleteZone" })).toBe(false);
    expect(readsOnly({ method: "POST", path: "/v1/zones" })).toBe(false);
  });
});

describe("a key in what a service gives back", () => {
  test("is hidden however it is written", () => {
    const write = (text: string) => hideKey(KEY, text);
    expect(write(`x${KEY}y`)).toBe("x[hidden]y");
    expect(write(Buffer.from(KEY).toString("hex").toUpperCase())).toBe("[hidden]");
    for (const before of ["", "u", "us", "user:"]) {
      const basic = Buffer.from(`${before}${KEY}`).toString("base64");
      expect(write(basic)).toContain("[hidden]");
      expect(write(basic).replace("[hidden]", "").length).toBeLessThanOrEqual(before.length + 6);
    }
  });
  test("also in escapes of JSON, in names and in values", () => {
    const escaped = [...KEY].map((c) => `\\u00${c.charCodeAt(0).toString(16)}`).join("");
    expect(hideKey(KEY, `{"${escaped}":["${escaped}"]}`)).toBe('{"[hidden]":["[hidden]"]}');
    expect(hideKey(KEY, `{"cut":"${escaped}`)).toBe('{"cut":"[hidden]');
  });
});

describe("calls with a key the agent never sees", () => {
  let service: Awaited<ReturnType<typeof fakeService>>;
  let tmp: Awaited<ReturnType<typeof tempHome>>;
  let keys: ServiceKeys;
  let now: number;
  let node: string;
  let asked: WantedCall[];
  let permit: Permit;
  let calls: ServiceCalls;
  let answer: (seen: Seen) => Response;
  beforeAll(async () => {
    service = await fakeService([HOST], (seen) => answer(seen));
  });
  afterAll(() => service.stop());
  beforeEach(async () => {
    tmp = await tempHome("devpit-services-");
    now = Date.now();
    node = "n1";
    asked = [];
    permit = { ok: false, message: "The operator was asked." };
    service.seen.length = 0;
    answer = () => Response.json({ fine: true });
    keys = new ServiceKeys(
      join(tmp.home, "services.json"),
      () => node,
      () => now,
    );
    calls = new ServiceCalls({
      keys,
      permit: async (call) => {
        asked.push(call);
        return permit;
      },
      // The name keeps its own port: the connection goes to the one of the test.
      reach: { ...service.reach, port: service.port },
    });
  });
  afterEach(() => tmp.cleanup());

  const keep = (over: Partial<Parameters<ServiceKeys["keep"]>[0]> = {}) =>
    keys.keep({
      id: "a1",
      host: HOST,
      value: KEY,
      agentId: "agent1",
      agent: "Ana",
      taskId: "t1",
      allWork: false,
      reads: true,
      freeWrites: false,
      days: 7,
      ...over,
    });
  const me: ProcessIdentity = {
    category: "technical",
    accountId: "acc",
    agentId: "agent1",
    taskId: "t1",
    turnId: "u1",
    began: "operator",
    theirs: true,
  };
  const session: ProcessIdentity = { ...me, category: "session", sessionId: "s1" };
  const call = (list: object[], who = me, host = HOST) => calls.answer({ host, calls: list }, who);
  const read = [{ method: "GET", path: "/v1/zones" }];
  const write = [{ method: "POST", path: "/v1/zones", body: { name: "a" } }];
  const words = (outcome: Awaited<ReturnType<typeof call>>) =>
    outcome.content.map(({ text }) => text).join("\n");

  test("a read goes at once, with the key the node adds", async () => {
    await keep();
    const outcome = await call([{ method: "GET", path: "/v1/zones", query: { page: "2" } }]);
    expect(words(outcome)).toContain("status 200");
    expect(service.seen).toHaveLength(1);
    expect(service.seen[0]?.path).toBe("/v1/zones?page=2");
    expect(service.seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(asked).toEqual([]);
    expect((await keys.list())[0]?.usedAt).toBeDefined();
  });

  test("the person's own header takes it, and no other", async () => {
    await keep({ header: "X-API-Key" });
    await call(read);
    expect(service.seen[0]?.headers.get("x-api-key")).toBe(KEY);
    expect(service.seen[0]?.headers.get("authorization")).toBeNull();
  });

  test("abuse case: a service that gives the key back does not show it", async () => {
    await keep();
    answer = ({ headers }) =>
      Response.json({ you: headers.get("authorization"), again: btoa(`user:${KEY}`) });
    const said = words(await call(read));
    expect(said).not.toContain(KEY);
    expect(said).not.toContain(btoa(KEY).slice(4, 20));
  });

  test("abuse case: a redirect takes the key nowhere", async () => {
    await keep();
    answer = () => new Response(null, { status: 302, headers: { location: "https://evil.com/" } });
    expect(words(await call(read))).toContain("not followed");
    expect(service.seen).toHaveLength(1);
  });

  test("abuse case: a name that leads to a private network gets nothing", async () => {
    await keep();
    const { mayReach: _, ...reach } = service.reach;
    const real = new ServiceCalls({ keys, permit: async () => permit, reach });
    const said = words(await real.answer({ host: HOST, calls: read }, me));
    expect(said).toContain("not one of the web's");
    expect(service.seen).toEqual([]);
  });

  test("abuse case: nobody else uses it", async () => {
    await keep();
    const others: ProcessIdentity[] = [
      { ...me, agentId: "agent2" },
      { ...me, taskId: "t2" },
      { category: "technical", accountId: "acc", agentId: "agent1", began: "operator" },
      { ...me, personId: "p1" },
      { ...me, checkOnly: true },
      ...(["schedule", "peer", "nanobot"] as const).map((began) => ({ ...me, began })),
      session,
    ];
    for (const who of others) expect((await call(read, who)).ok).toBe(false);
    expect((await call(read, me, "api.example.org")).ok).toBe(false);
    expect(service.seen).toEqual([]);
  });

  test("good for all the work of its agent, its sessions too, and still of no other", async () => {
    await keep({ allWork: true });
    expect((await call(read, { ...me, taskId: "t2" })).ok).toBe(true);
    expect((await call(read, session)).ok).toBe(true);
    expect((await call(read, { ...session, agentId: "agent2" })).ok).toBe(false);
  });

  test("a write waits for the click, for exactly these calls", async () => {
    await keep();
    expect(words(await call([...read, ...write]))).toBe("The operator was asked.");
    expect(service.seen).toEqual([]);
    expect(asked[0]).toMatchObject({
      server: HOST,
      tool: "service_call",
      taskId: "t1",
      service: { keyId: "a1" },
      args: { host: HOST, calls: [...read, ...write] },
    });
    permit = { ok: true, grant: {} as never };
    expect((await call(write)).ok).toBe(true);
    expect(service.seen.map(({ method, body }) => `${method} ${body}`)).toEqual([
      'POST {"name":"a"}',
    ]);
  });

  test("the first that fails ends them, and none is sent again", async () => {
    await keep();
    permit = { ok: true, grant: {} as never };
    answer = () => new Response("no", { status: 500 });
    expect(words(await call([...write, ...write, ...write]))).toContain("The other 2 did not go");
    expect(service.seen).toHaveLength(1);
  });

  test("a DELETE goes alone, and what the card cannot show whole is not asked", async () => {
    await keep();
    const erase = { method: "DELETE", path: "/v1/zones/1" };
    expect(words(await call([...write, erase]))).toContain("alone");
    const long = [{ method: "POST", path: "/v1", body: "a".repeat(7000) }];
    expect(words(await call(long))).toContain("too long");
    expect(asked).toEqual([]);
  });

  test("with reads off, a read asks too", async () => {
    await keep({ reads: false });
    expect((await call(read)).ok).toBe(false);
    expect(asked).toHaveLength(1);
  });

  test("let to write in its task, it writes without a click, for a while and so many times", async () => {
    await keep({ freeWrites: true });
    expect((await call(write)).ok).toBe(true);
    expect(asked).toEqual([]);
    expect((await keys.list())[0]?.writes?.left).toBe(FREE_WRITES - 1);
    now += 61 * 60_000;
    expect((await call(write)).ok).toBe(false);
  });

  test("abuse case: let to write, it still asks to erase, or when a file came with the turn", async () => {
    await keep({ freeWrites: true });
    for (const one of [
      { method: "DELETE", path: "/v1/zones/1" },
      { method: "POST", path: "/v1/zones/1/delete" },
      { method: "POST", path: "/graphql", body: { query: "mutation { deleteZone(id: 1) }" } },
      { method: "POST", path: "/batch", body: [] },
    ])
      expect((await call([one])).ok).toBe(false);
    expect((await call(write, { ...me, files: true })).ok).toBe(false);
    expect((await call([{ method: "POST", path: "/a", body: { _method: "DELETE" } }])).ok).toBe(
      false,
    );
    expect(service.seen).toEqual([]);
  });

  test("abuse case: free writes never go with all the work of an agent", async () => {
    await keep({ freeWrites: true, allWork: true });
    expect((await keys.list())[0]?.writes).toBeUndefined();
  });

  test("it ends on its last day, when it is removed and with another pairing", async () => {
    await keep();
    node = "n2";
    expect((await call(read)).ok).toBe(false);
    node = "n1";
    expect((await call(read)).ok).toBe(true);
    now += 8 * 86_400_000;
    expect((await call(read)).ok).toBe(false);
    await keys.tidy();
    expect(await keys.values()).toEqual([]);
    await keep();
    await keys.remove("a1");
    expect((await call(read)).ok).toBe(false);
  });

  test("it ends with its work; one for all the agent's work only with the agent", async () => {
    await keep();
    await keys.ended("a1", "task");
    expect(await keys.list()).toEqual([]);
    await keep({ allWork: true });
    await keys.ended("a1", "task");
    expect(await keys.list()).toHaveLength(1);
    await keys.ended("a1", "all");
    expect(await keys.list()).toEqual([]);
  });

  test("its values are in no list", async () => {
    await keep();
    expect(JSON.stringify(await keys.list())).not.toContain(KEY);
  });
});
