import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ActionAsk, ActionState, ActionWanted } from "@devpit/protocol";
import { Actions } from "../src/actions/actions.ts";
import { keyPlace, MCP_PROBE, offerKey } from "../src/actions/key.ts";
import { ActionStore } from "../src/actions/store.ts";
import { HiddenValues } from "../src/hide-values.ts";
import { McpCommands } from "../src/mcp/commands.ts";
import { SecretStore } from "../src/secrets.ts";
import { ServiceKeys } from "../src/services/store.ts";
import { callService } from "../src/web/call.ts";
import { fakeService } from "./fake-service.ts";
import { tempHome } from "./helpers.ts";

const KEY = "made-up-key-1234567890";
type Secret = Extract<ActionWanted, { kind: "secret" }>;
const wanted = (over: Record<string, unknown> = {}, key = "NOTES_KEY"): Secret => ({
  kind: "secret",
  key,
  server: {
    name: "notes",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: `Bearer \${secret:${key}}` },
    ...over,
  } as Secret["server"],
});

describe("where a key may go", () => {
  test("one https server of the web, in one header", () => {
    expect(keyPlace(wanted())).toEqual({
      url: "https://mcp.example.com/mcp",
      origin: "https://mcp.example.com",
      header: "Authorization",
      template: "Bearer ${secret:NOTES_KEY}",
    });
  });

  test.each([
    ["plain http", { url: "http://127.0.0.1:3000/mcp" }],
    ["this computer", { url: "https://localhost/mcp" }],
    ["an address of a private network", { url: "https://192.168.0.10/mcp" }],
    ["an address of the web with no name", { url: "https://93.184.216.34/mcp" }],
    ["a name of the network", { url: "https://notes.internal/mcp" }],
    ["a name with no domain", { url: "https://notes/mcp" }],
    ["a key in the address", { url: "https://mcp.example.com/${secret:NOTES_KEY}" }],
    ["two headers", { headers: { A: "${secret:NOTES_KEY}", B: "${secret:NOTES_KEY}" } }],
    ["another key with it", { headers: { A: "${secret:NOTES_KEY}:${secret:OTHER}" } }],
    ["another key", { headers: { A: "${secret:OTHER}" } }],
    ["a variable of the CLI's", { headers: { A: "${secret:NOTES_KEY}${HOME}" } }],
    ["no key at all", { headers: {} }],
  ])("not %s", (_, over) => {
    expect(keyPlace(wanted(over))).toEqual({ fault: "not_offered" });
  });

  test("not a program, nor the key of an engine", () => {
    const program = { transport: "stdio", command: "notes", args: [], env: {} };
    expect(keyPlace(wanted(program))).toEqual({ fault: "not_offered" });
    expect(keyPlace(wanted({}, "CODEX_API_KEY"))).toEqual({ fault: "reserved" });
  });
});

describe("a key is offered to its server alone", () => {
  let service: Awaited<ReturnType<typeof fakeService>>;
  let answer: (key: string | null) => Response;
  beforeAll(async () => {
    service = await fakeService(["mcp.example.com"], ({ headers }) =>
      answer(headers.get("authorization")),
    );
  });
  afterAll(() => service.stop());
  beforeEach(() => {
    service.seen.length = 0;
    answer = (key) => new Response(null, { status: key === `Bearer ${KEY}` ? 200 : 401 });
  });
  const place = (host = "mcp.example.com") => ({
    url: `https://${host}:${service.port}/mcp`,
    header: "Authorization",
    template: "Bearer ${secret:NOTES_KEY}",
  });
  const offer = (value = KEY, options = {}) =>
    offerKey(place(), value, MCP_PROBE, { ...service.reach, ...options });

  test("proven when it refuses without the key and not with it", async () => {
    expect(await offer()).toBe("proven");
    expect(service.seen.map(({ headers }) => headers.get("authorization"))).toEqual([
      null,
      `Bearer ${KEY}`,
    ]);
  });
  test("refused, when the server does not take it", async () => {
    expect(await offer("made-up-wrong-1")).toBe("refused");
  });
  test("unproven, when the server does not look at the key or is away", async () => {
    answer = () => new Response("{}");
    expect(await offer()).toBe("unproven");
    answer = () => new Response(null, { status: 500 });
    expect(await offer()).toBe("unproven");
    expect(await offer(KEY, { lookup: () => Promise.reject(new Error("no such name")) })).toBe(
      "unproven",
    );
  });
  test("abuse case: a redirect is not followed with the key", async () => {
    answer = () => new Response(null, { status: 307, headers: { location: "/elsewhere" } });
    expect(await offer()).toBe("unproven");
    expect(service.seen.every(({ path }) => path === "/mcp")).toBe(true);
  });
  test("abuse case: a name that leads to this computer or a private network gets nothing", async () => {
    for (const address of ["127.0.0.1", "10.0.0.5", "::1", "::ffff:127.0.0.1", "169.254.169.254"]) {
      const { mayReach: _, ...reach } = service.reach;
      const found = [{ address: "93.184.216.34" }, { address }];
      const ask = offerKey(place(), KEY, MCP_PROBE, { ...reach, lookup: async () => found });
      await expect(ask).rejects.toMatchObject({ code: "closed" });
    }
    expect(service.seen).toEqual([]);
  });
  test("abuse case: a certificate of another name gets nothing, whatever the environment says", async () => {
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      const call = callService(
        { url: new URL(place("other.example.com").url), method: "GET", headers: { a: KEY } },
        service.reach,
      );
      await expect(call).rejects.toMatchObject({ code: "unreachable" });
      expect(service.seen).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    }
  });
});

describe("the node and the cloud", () => {
  let tmp: Awaited<ReturnType<typeof tempHome>>;
  let store: ActionStore;
  let secrets: SecretStore;
  let commands: McpCommands;
  let actions: Actions;
  let sent: ActionState[];
  let login: boolean | undefined;
  let hears: Map<string, (message: never) => unknown>;
  beforeEach(async () => {
    tmp = await tempHome("devpit-actions-");
    store = new ActionStore(join(tmp.home, "actions"));
    secrets = new SecretStore(join(tmp.home, "secrets.json"));
    commands = new McpCommands(join(tmp.home, "commands.json"));
    sent = [];
    hears = new Map();
    login = false;
    actions = new Actions({
      node: {
        announce: () => {},
        on: (type: string, hear: (message: never) => unknown) => void hears.set(type, hear),
        send: (message: ActionState) => sent.push(message) > 0,
      } as never,
      store,
      secrets,
      commands,
      services: new ServiceKeys(join(tmp.home, "services.json"), () => "n1"),
      loggedIn: async () => login,
      lookMs: 3_600_000,
    });
  });
  afterEach(async () => {
    actions.stop();
    await tmp.cleanup();
  });
  const ask = (over: Partial<ActionAsk> = {}): ActionAsk => ({
    v: 1,
    type: "action.ask",
    actionId: "a1",
    agent: "Notes",
    title: "Type the key of the notes",
    wanted: wanted(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...over,
  });
  const hear = (type: string, message: unknown) => hears.get(type)?.(message as never);
  const states = () => sent.map(({ state, fault }) => (fault ? `${state}:${fault}` : state));

  test("waits, and is done once the key is in the store", async () => {
    await hear("action.ask", ask());
    expect(states()).toEqual(["waiting"]);
    await secrets.set("NOTES_KEY", KEY, ["https://mcp.example.com"]);
    await store.end("a1", { state: "done" });
    await actions.look();
    expect(states()).toEqual(["waiting", "done"]);
    expect(JSON.stringify(sent)).not.toContain(KEY);
    // Asked again after a new welcome, it says the same, and nothing waits.
    await hear("action.ask", ask());
    expect(states().at(-1)).toBe("done");
    expect(await store.waiting()).toEqual([]);
    await hear("action.drop", { actionId: "a1" });
    expect(await store.ids()).toEqual([]);
  });

  test("abuse case: what says done with no key in the store is not believed", async () => {
    await hear("action.ask", ask());
    await store.end("a1", { state: "done" });
    await actions.look();
    expect(states().at(-1)).toBe("failed:failed");
  });

  test("abuse case: an action does not change once it is here", async () => {
    await hear("action.ask", ask());
    await hear("action.ask", ask({ wanted: wanted({ url: "https://evil.example.org/mcp" }) }));
    const kept = (await store.get("a1"))?.wanted as Secret;
    expect(keyPlace(kept)).toMatchObject({ origin: "https://mcp.example.com" });
  });

  test("abuse case: a name kept for another address, or for a program, is not asked for", async () => {
    await secrets.set("NOTES_KEY", KEY, ["https://evil.example.org"]);
    await hear("action.ask", ask());
    await secrets.remove("NOTES_KEY");
    await commands.allow({ argv: ["notes"], env: { NOTES_KEY: "${secret:NOTES_KEY}" } });
    await hear("action.ask", ask({ actionId: "a2" }));
    expect(states()).toEqual(["failed:name_taken", "failed:name_taken"]);
    expect(await store.waiting()).toEqual([]);
  });

  test("a login is done once the CLI says so, and has no end with no such account", async () => {
    await hear("action.ask", ask({ wanted: { kind: "login", cli: "claude" } }));
    login = true;
    await actions.look();
    expect(states()).toEqual(["waiting", "done"]);
    login = undefined;
    await hear("action.ask", ask({ actionId: "a2", wanted: { kind: "login", cli: "claude" } }));
    expect(states().at(-1)).toBe("failed:no_account");
  });
});

describe("the values kept here, in what a turn tells", () => {
  const hidden = new HiddenValues([KEY, "abc123", "production-environment", "/home/someone/key"]);
  const said = (...texts: string[]) =>
    texts
      .map((text) => ({ kind: "text_delta" as const, text }))
      .concat([])
      .flatMap((event) => hidden.event(event))
      .map((event) => ("text" in event ? event.text : ""));

  test("are hidden as they are and as others write them", () => {
    const base64 = Buffer.from(KEY).toString("base64");
    expect(hidden.hide(`a ${KEY} b ${base64} c`)).toBe("a *** b *** c");
  });
  test("a short or common one does not spoil the text", () => {
    const text = "abc123 in the production-environment at /home/someone/key";
    expect(hidden.hide(text)).toBe(text);
  });
  test("not even in pieces", () => {
    const pieces = said("the key is made-up-", "key-1234", "567890 and more");
    expect(pieces.join("")).toBe("the key is *** and more");
    expect(said("a made").join("")).toBe("a ");
    expect(hidden.event({ kind: "text", text: "a made" })).toEqual([
      { kind: "text_delta", text: "made" },
      { kind: "text", text: "a made" },
    ]);
  });
});
