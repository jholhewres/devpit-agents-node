import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionStore, SecretStore, saveCredentials, saveNodeKey } from "@devpit/node-core";
import type { ActionAsk } from "@devpit/protocol";
import { eventually } from "../../../packages/core/test/fake-cloud.ts";
import { fakeService, type Seen } from "../../../packages/core/test/fake-service.ts";
import { type CommandContext, createContext } from "../src/context.ts";
import { type Screen, startScreen } from "../src/screen/server.ts";
import { browse, CHROME, type Tab } from "./browser.ts";

const KEY = "made-up-key-1234567890";
const HOST = "api.example.com";

let service: Awaited<ReturnType<typeof fakeService>>;
let answer: (seen: Seen) => Response;
let dir: string;
let ctx: CommandContext;
let screen: Screen;
let tab: Tab | undefined;
let logged: string[];

const needsKey = ({ headers }: Seen) =>
  headers.get("authorization") === `Bearer ${KEY}`
    ? Response.json({ ok: true })
    : new Response(null, { status: 401 });

beforeAll(async () => {
  service = await fakeService([HOST], (seen) => answer(seen));
});
afterAll(() => service.stop());
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-asked-"));
  logged = [];
  answer = needsKey;
  service.seen.length = 0;
  const say = (line: string) => logged.push(line);
  const env = { HOME: dir, DEVPIT_NODE_HOME: join(dir, "node"), PATH: "/usr/bin:/bin" };
  ctx = await createContext(env, say, say, "dev");
  await saveNodeKey(ctx.paths, { publicKey: "x", privateKeyPem: "PEM" });
  await saveCredentials(ctx.paths, {
    nodeId: "n1",
    accountId: "acc1",
    token: "t".repeat(43),
    cloud: "ws://127.0.0.1:9/node",
    pairedAt: "2026-12-11T00:00:00.000Z",
  });
  screen = startScreen(ctx, { log: say, reach: { ...service.reach, port: service.port } });
});
afterEach(async () => {
  await tab?.close();
  tab = undefined;
  screen?.stop();
  await rm(dir, { recursive: true, force: true });
});

const ask = (wanted: ActionAsk["wanted"], over: Partial<ActionAsk> = {}) =>
  new ActionStore(ctx.paths.actions).keep({
    v: 1,
    type: "action.ask",
    actionId: "act1",
    agent: "Ana",
    title: "Key of the DNS service",
    why: "To point the new site at the server.",
    wanted,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...over,
  } as ActionAsk);
const ofService = {
  kind: "service",
  host: HOST,
  check: "/v1/me",
  agentId: "ag1",
  taskId: "t1",
} as const;
const ofServer = {
  kind: "secret",
  key: "DNS_KEY",
  server: {
    name: "dns",
    transport: "http",
    url: `https://${HOST}/mcp`,
    headers: { Authorization: "Bearer ${secret:DNS_KEY}" },
  },
} as unknown as ActionAsk["wanted"];

const call = async (path: string, body?: object, headers: Record<string, string> = {}) => {
  const [base = "", token = ""] = screen.url.split("#");
  const answered = await fetch(new URL(path, base), {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: answered.status, text: await answered.text() };
};
const choice = {
  id: "act1",
  host: HOST,
  confirm: HOST,
  value: KEY,
  days: "7",
  allWork: "no",
  reads: "yes",
  freeWrites: "no",
};
/** The id an action has on the screen now. */
const shown = async (id = "act1"): Promise<string> =>
  JSON.parse((await call("/api/state")).text).asked.find((one: { id: string }) =>
    one.id.startsWith(`${id}~`),
  )?.id ?? id;
const keep = async (over: Record<string, string> = {}) =>
  JSON.parse(
    (await call("/api/actions/service", { ...choice, ...over, id: await shown(over.id) })).text,
  );

/** Every file under the node's folder but the two stores of keys. */
async function elsewhere(): Promise<string> {
  const files = await readdir(join(dir, "node"), { recursive: true, withFileTypes: true });
  const kept = [ctx.paths.secrets, ctx.paths.services];
  const texts = files
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => !kept.includes(path))
    .map((path) => readFile(path, "utf8"));
  return (await Promise.all(texts)).join("\n");
}

describe("a key typed on the computer's own window", () => {
  test("goes to its address, is checked and kept, and is told nowhere else", async () => {
    await ask(ofServer);
    const { text } = await call("/api/actions/keep", {
      id: await shown(),
      origin: `https://${HOST}`,
      value: KEY,
    });
    expect(JSON.parse(text)).toEqual({ ok: true, checked: true });
    expect(await new SecretStore(ctx.paths.secrets).values()).toEqual([KEY]);
    const state = (await call("/api/state")).text;
    for (const told of [text, state, logged.join("\n"), await elsewhere()])
      expect(told).not.toContain(KEY);
  });

  test("the key of a service too, in the store apart", async () => {
    await ask(ofService);
    expect(await keep()).toEqual({ ok: true, checked: true });
    expect(await new SecretStore(ctx.paths.secrets).values()).toEqual([]);
    const state = JSON.parse((await call("/api/state")).text);
    expect(state.asked).toEqual([]);
    expect(state.serviceKeys).toMatchObject([
      { host: HOST, agent: "Ana", taskId: "t1", reads: true },
    ]);
    for (const told of [JSON.stringify(state), logged.join("\n"), await elsewhere()])
      expect(told).not.toContain(KEY);
    expect(await call("/api/services/remove", { id: "act1" })).toMatchObject({ status: 200 });
    expect(JSON.parse((await call("/api/state")).text).serviceKeys).toEqual([]);
  });

  test("abuse case: an address the person did not confirm gets nothing", async () => {
    await ask(ofService);
    for (const confirm of ["", "yes", "example.com", "example.org"])
      expect(await keep({ confirm })).toEqual({ ok: false, why: "not_confirmed" });
    expect(await keep({ host: "api.example.org" })).toEqual({ ok: false, why: "changed" });
    expect(service.seen).toEqual([]);
  });

  test("abuse case: a key that is wrong, short or for a header that steers is not kept", async () => {
    await ask(ofService);
    expect(await keep({ value: "another-key-0987654321" })).toEqual({ ok: false, why: "refused" });
    expect(await keep({ value: "short" })).toEqual({ ok: false, why: "too_short" });
    expect(await keep({ value: `${KEY}\r\nX: y` })).toEqual({ ok: false, why: "not_a_key" });
    expect(await keep({ header: "Host" })).toEqual({ ok: false, why: "bad_header" });
    expect(JSON.parse((await call("/api/state")).text).serviceKeys).toEqual([]);
  });

  test("the log says what was let, and never the key", async () => {
    await ask(ofService);
    expect(await keep({ freeWrites: "yes" })).toEqual({ ok: true, checked: true });
    const line = logged.find((one) => one.includes("service was kept")) ?? "";
    for (const part of [HOST, "agent ag1", "task t1", "7 days", "writes without a click"])
      expect(line).toContain(part);
    expect(logged.join("\n")).not.toContain(KEY);
  });

  test("one that cannot be proven is kept only once the person says so", async () => {
    answer = () => Response.json({ open: "to all" });
    await ask(ofService);
    expect(await keep()).toEqual({ ok: false, why: "unproven" });
    expect(await keep({ sure: "yes" })).toEqual({ ok: true, checked: false });
  });

  test("abuse case: another site's page and one without the token keep nothing", async () => {
    await ask(ofService);
    const [base = ""] = screen.url.split("#");
    // A browser asks first whether another site may send the token, and is told nothing.
    const asks = await fetch(new URL("/api/actions/service", base), {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    expect(asks.status).toBeGreaterThanOrEqual(400);
    expect(asks.headers.get("access-control-allow-origin")).toBeNull();
    const none = { authorization: "Bearer no" };
    expect((await call("/api/actions/service", choice, none)).status).toBeGreaterThanOrEqual(400);
    expect(service.seen).toEqual([]);
  });

  test("declined, over or unknown, it is gone", async () => {
    await ask(ofService);
    await call("/api/actions/decline", { id: await shown() });
    expect(await keep()).toEqual({ ok: false, why: "gone" });
    await ask(ofService, { actionId: "act2", expiresAt: new Date(Date.now() - 1).toISOString() });
    expect(await keep({ id: "act2" })).toEqual({ ok: false, why: "gone" });
  });
});

test.if(CHROME !== undefined)(
  "the card says who asked and where the key goes, and keeps what was chosen",
  async () => {
    await ask({ ...ofService }, { title: "<b>devpit says</b> type it" });
    const page = await browse(screen.url);
    tab = page;
    const at = (id: string) => `document.querySelector('[id^="${id}"]')`;
    await eventually(() => page.read(`!!${at("ask-end-act1")}`), 10_000);
    const card = await page.read<string>(`document.querySelector(".asked").textContent`);
    expect(card).toContain("“Ana”");
    expect(card).toContain("<b>devpit says</b> type it");
    expect(await page.read<string>(`document.querySelector(".asked .host").textContent`)).toBe(
      HOST,
    );
    expect(await page.read(`${at("ask-writes-act1")}.checked`)).toBe(false);
    await page.read(`${at("ask-writes-act1")}.click()`);
    // All its work and writing without a click never go together.
    await page.read(`document.querySelector('[name^="ask-work-act1"][value="all"]').click()`);
    expect(await page.read(`${at("ask-writes-act1")}.checked`)).toBe(false);
    await page.read(`${at("ask-end-act1")}.focus()`);
    await page.type(HOST);
    const value = `document.querySelector('.asked input[type="password"]')`;
    await page.read(`${value}.focus()`);
    await page.type(KEY);
    // Nothing goes by a key pressed: only by the button.
    await page.press("Enter");
    expect(service.seen).toEqual([]);
    await page.read(`${at("yes-act1")}.click()`);
    await eventually(() => page.read(`!document.querySelector(".asked")`), 10_000);
    const [kept] = JSON.parse((await call("/api/state")).text).serviceKeys;
    expect(kept).toMatchObject({ host: HOST, allWork: true, reads: true });
    expect(kept.writes).toBeUndefined();
    expect(await page.read<string>("document.body.innerHTML")).not.toContain(KEY);
  },
  60_000,
);
