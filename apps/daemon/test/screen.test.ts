import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { childEnv, saveCredentials, saveNodeKey, streamLogger } from "@devpit/node-core";
import { DATA_PLACES } from "@devpit/protocol";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { eventually, until } from "../../../packages/core/test/fake-cloud.ts";
import { ChoiceLog } from "../src/choices.ts";
import { type CommandContext, createContext } from "../src/context.ts";
import { holdInstance } from "../src/instance.ts";
import { unpairNode } from "../src/pairing.ts";
import { uidInTable } from "../src/screen/peer.ts";
import { type Screen, type ScreenOptions, startScreen } from "../src/screen/server.ts";
import { VERSION } from "../src/version.ts";

const TOKEN = "tok_SECRET_q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2";
const main = new URL("../src/main.ts", import.meta.url).pathname;

let dir: string;
let home: string;
let cloud: ReturnType<typeof Bun.serve>;
let approved: boolean;
let grants: number;
let complete: boolean;
let revoked: { auth: string | null }[];
let revokeStatus: number;
let screen: Screen | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-screen-"));
  home = join(dir, "node");
  approved = false;
  grants = 0;
  complete = false;
  revoked = [];
  revokeStatus = 204;
  cloud = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/api/node/revoke") {
        revoked.push({ auth: req.headers.get("authorization") });
        return new Response(null, { status: revokeStatus });
      }
      if (path === "/api/node/grants") grants++;
      if (path === "/api/node/grants")
        return Response.json({
          grantId: "g1",
          userCode: "WDJB-MJHT",
          verificationUri: "http://127.0.0.1:5173/pair",
          ...(complete
            ? { verificationUriComplete: "http://127.0.0.1:5173/pair?code=WDJB-MJHT" }
            : {}),
          pollSecret: "q8Yk3l2Vw9sX0aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3",
          interval: 1,
          expiresIn: 60,
        });
      return Response.json(
        approved
          ? { status: "approved", nodeId: "n1", accountId: "acc1", token: TOKEN }
          : { status: "pending" },
      );
    },
  });
});
afterEach(async () => {
  screen?.stop();
  screen = undefined;
  cloud.stop(true);
  await rm(dir, { recursive: true, force: true });
});

/** What the page is told. */
type Shown = {
  paired: boolean;
  pairing?: { code?: string; error?: string };
  settings: Record<string, unknown>;
};

const context = (): Promise<CommandContext> =>
  createContext(
    { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
    () => {},
    () => {},
    "dev",
  );

async function open(options: ScreenOptions = {}) {
  const ctx = await context();
  const opened = startScreen(ctx, options);
  screen = opened;
  const [base = "", token = ""] = opened.url.split("#");
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const state = async () => (await call("/api/state")).json() as Promise<Shown>;
  const set = async (key: string, value: string) =>
    (await call("/api/settings", { key, value })).json();
  return { ctx, base, token, call, state, set };
}

async function paired() {
  const ctx = await context();
  await saveNodeKey(ctx.paths, { publicKey: "x", privateKeyPem: "PEM" });
  await saveCredentials(ctx.paths, {
    nodeId: "n1",
    accountId: "acc1",
    token: TOKEN,
    cloud: `ws://127.0.0.1:${cloud.port}/node`,
    pairedAt: "2026-12-11T00:00:00.000Z",
  });
}

function cli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync([process.execPath, main, ...args], {
    env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin", ...env },
    cwd: dir,
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

describe("the local screen", () => {
  test("whether the node starts with the computer shows and changes there, when a service of the account runs it", async () => {
    const { state } = await open();
    expect(await state()).not.toHaveProperty("autostart");
    screen?.stop();
    const bin = join(dir, "bin");
    await fakeBin(
      bin,
      "systemctl",
      `case "$2" in
  show) printf 'ActiveState=active\\nUnitFileState=%s\\nNRestarts=0\\n' "$(cat ${dir}/file)" ;;
  enable | disable) echo "$2d" > ${dir}/file ;;
esac`,
    );
    const units = join(dir, ".config", "systemd", "user");
    await mkdir(units, { recursive: true });
    await writeFile(join(units, "devpit-node-dev.service"), "[Unit]\n");
    await writeFile(join(dir, "file"), "enabled\n");
    const ctx = await context();
    Object.assign(ctx.env, { DEVPIT_NODE_PLATFORM: "linux", PATH: `${bin}:/usr/bin:/bin` });
    const page = startScreen(ctx);
    screen = page;
    const [base = "", token = ""] = page.url.split("#");
    const ask = async (path: string, body?: unknown) =>
      (
        await fetch(new URL(path, base), {
          method: body ? "POST" : "GET",
          headers: { authorization: `Bearer ${token}` },
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
      ).json();
    expect(await ask("/api/state")).toMatchObject({ autostart: true });
    // Counted aside: the page shows it once it is there.
    let seen: { disk?: unknown } = {};
    while (!seen.disk) seen = (await ask("/api/state")) as typeof seen;
    expect(seen.disk).toEqual({ home: expect.any(Number), conversations: 0 });
    expect(await ask("/api/settings", { key: "autostart", value: "deny" })).toEqual({ ok: true });
    expect(await ask("/api/state")).toMatchObject({ autostart: false });
  });

  test("a new version shows with its own link, and a click for another or a bad one installs nothing", async () => {
    const { ctx, call, state } = await open({ app: "0.7.0" });
    const window = expect.stringContaining("/devpit-agents-linux-x64.deb");
    expect(await state()).toMatchObject({ version: VERSION, update: { window } });
    const kept = { seed: "0123456789abcdef", serial: 1, offered: "99.0.0" };
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(ctx.paths.updateState, JSON.stringify(kept), { mode: 0o600 });
    const { update } = (await state()) as unknown as { update: object };
    expect(update).toEqual({
      version: "99.0.0",
      news: expect.stringMatching(/^https:\/\/github\.com\/.+\/tag\/v99\.0\.0$/),
      window,
    });
    expect((await call("/api/update", { version: "--from" })).status).toBe(400);
    // A checkout is no installation: what it says is shown, and nothing else changes.
    expect(await (await call("/api/update", { version: "98.0.0" })).json()).toEqual({ ok: true });
    await eventually(
      async () => "error" in ((await state()) as unknown as { update: object }).update,
    );
  });

  describe("the MCP servers of the CLI's own", () => {
    const servers = async ({ state }: Awaited<ReturnType<typeof open>>) => {
      const { settings } = await state();
      return [settings["mcp.cli-servers"], settings["mcp.cli-servers.choice"]];
    };
    const pairs = async ({ call, state }: Awaited<ReturnType<typeof open>>) => {
      approved = true;
      await call("/api/pair", { cloud: `http://127.0.0.1:${cloud.port}` });
      await eventually(async () => {
        const { paired, pairing } = await state();
        return paired === true && !pairing;
      }, 10_000);
    };

    test("are on in a new installation once it is connected, not before", async () => {
      const page = await open();
      expect(await servers(page)).toEqual([false, "new"]);
      await pairs(page);
      expect(await servers(page)).toEqual([true, "on"]);
    }, 20_000);

    test("stay off when turned off before it is connected", async () => {
      const page = await open();
      await page.set("mcp.cli-servers", "deny");
      await pairs(page);
      expect(await servers(page)).toEqual([false, "off"]);
    }, 20_000);

    test("one that was on before it had the skills in it says so once", async () => {
      const page = await open();
      await mkdir(home, { recursive: true, mode: 0o700 });
      const before = { commands: [], origins: [], cliServers: true };
      await writeFile(join(home, "mcp-commands.json"), JSON.stringify(before), { mode: 0o600 });
      expect(await servers(page)).toEqual([true, "on_before_skills"]);
      await page.set("mcp.cli-skills", "deny");
      expect(await servers(page)).toEqual([true, "servers_only"]);
      // Off and on again, the servers bring back no skills that were refused.
      await page.set("mcp.cli-servers", "deny");
      expect(await servers(page)).toEqual([false, "off"]);
      await page.set("mcp.cli-servers", "allow");
      expect(await servers(page)).toEqual([true, "servers_only"]);
      await page.set("mcp.cli-skills", "allow");
      expect(await servers(page)).toEqual([true, "on"]);
    });

    test("a word on the skills alone leaves a new installation new, its servers on once connected", async () => {
      const page = await open();
      await page.set("mcp.cli-skills", "deny");
      expect(await servers(page)).toEqual([false, "new"]);
      await pairs(page);
      expect(await servers(page)).toEqual([true, "servers_only"]);
    }, 20_000);

    test("the skills left out are said with why, never where a link leads", async () => {
      const page = await open();
      const skills = join(dir, ".claude", "skills");
      await mkdir(join(skills, "own"), { recursive: true });
      await writeFile(join(skills, "own", "SKILL.md"), "# own");
      await mkdir(join(skills, "unfinished"));
      await symlink(join(dir, "secret-place"), join(skills, "gone"));
      const answer = await (await page.call("/api/skills")).text();
      expect(JSON.parse(answer)).toEqual({
        accounts: [{ name: "", left: [{ name: "gone", out: "The folder it links to is gone." }] }],
      });
      expect(answer).not.toContain("secret-place");
    });

    test.each(["settings.json", "mcp-commands.json"])(
      "an installation from before, with its %s, is only asked",
      async (file) => {
        const page = await open();
        await mkdir(home, { recursive: true, mode: 0o700 });
        const before = { commands: [], origins: ["https://a.example"], cliServers: false };
        await writeFile(join(home, file), JSON.stringify(before), { mode: 0o600 });
        expect(await servers(page)).toEqual([false, "unchosen"]);
        await pairs(page);
        expect(await servers(page)).toEqual([false, "unchosen"]);
        // Another choice is not this one.
        await page.set("mcp.origins.add", "https://b.example");
        expect(await servers(page)).toEqual([false, "unchosen"]);
        await page.set("mcp.cli-servers", "deny");
        await page.set("mcp.origins.add", "https://c.example");
        expect(await servers(page)).toEqual([false, "off"]);
      },
      20_000,
    );
  });

  test("pairs: the code and link show, and an approval ends in a paired node", async () => {
    const { call, state } = await open();
    expect(await state()).toMatchObject({ env: "dev", paired: false, places: DATA_PLACES });
    const started = Date.now();
    expect(
      await (await call("/api/pair", { cloud: `http://127.0.0.1:${cloud.port}` })).json(),
    ).toEqual({ ok: true });
    let shown = await state();
    while (!shown.pairing?.code) shown = await state();
    expect(shown.pairing).toMatchObject({ code: "WDJB-MJHT", uri: "http://127.0.0.1:5173/pair" });
    approved = true;
    // The credentials are on disk a moment before the pairing is over.
    while (!shown.paired || shown.pairing) {
      await Bun.sleep(100);
      shown = await state();
    }
    expect(shown).toMatchObject({ nodeId: "n1" });
    expect(Date.now() - started).toBeLessThan(10_000);
    // What the page is told never holds the node's token or the poll secret.
    expect(JSON.stringify(shown)).not.toContain("SECRET");
    expect(JSON.stringify(shown)).not.toContain("q8Yk3l2Vw9sX0aB4");
  }, 20_000);

  test("a home the node cannot keep a key in is refused before any code is asked for", async () => {
    await mkdir(join(dir, "shared"));
    await chmod(join(dir, "shared"), 0o777);
    home = join(dir, "shared", "node");
    const { call, state } = await open();
    await call("/api/pair", { cloud: `http://127.0.0.1:${cloud.port}` });
    let shown = await state();
    while (!shown.pairing?.error) shown = await state();
    expect(shown.pairing.error).toContain("can be changed by other accounts");
    expect(grants).toBe(0);
  });

  test("a pairing that fails says why, and one cancelled leaves nothing behind", async () => {
    const { call, state } = await open();
    await call("/api/pair", { cloud: "http://127.0.0.1:1" });
    let shown = await state();
    while (!shown.pairing?.error) shown = await state();
    expect(shown.pairing?.error).toContain("Could not reach the cloud");
    await call("/api/pair", { cloud: `http://127.0.0.1:${cloud.port}` });
    while (!shown.pairing?.code) shown = await state();
    await call("/api/pair/cancel", {});
    approved = true;
    await Bun.sleep(1500);
    expect(await state()).toMatchObject({ paired: false });
    expect((await state()).pairing).toBeUndefined();
  }, 20_000);

  test("a folder that keeps keys is added only once the person is sure", async () => {
    const { call, set, state } = await open();
    const keys = join(dir, ".ssh");
    await mkdir(keys);
    const listed = async () => (await state()).settings.folders;
    expect(await set("folders.add", keys)).toMatchObject({ ok: false, logins: keys });
    expect(await listed()).toEqual([]);
    // One that leads there, or that holds the folder of an account, is asked about by its real path.
    await symlink(keys, join(dir, "link"));
    expect(await set("folders.add", join(dir, "link"))).toMatchObject({ logins: keys });
    const deep = join(dir, "work", "claude", "acme");
    await mkdir(deep, { recursive: true, mode: 0o700 });
    expect(await set("claude-profiles.add", `acme=${deep}`)).toMatchObject({ ok: true });
    expect(await set("folders.add", join(dir, "work"))).toMatchObject({
      logins: join(dir, "work"),
    });
    expect(await set("folders.add", dir)).not.toHaveProperty("logins");
    const sure = { key: "folders.add", value: keys, sure: "yes" };
    expect(await (await call("/api/settings", sure)).json()).toMatchObject({ ok: true });
    expect(await listed()).toEqual([keys]);
  }, 20_000);

  test("edits each setting through the node's own stores, and the CLI shows the same", async () => {
    const { set, state } = await open();
    const work = join(dir, "work");
    await mkdir(work);
    expect((await state()).settings["folders.automatic"]).toBe(true);
    expect(await set("folders.automatic", "deny")).toEqual({ ok: true });
    expect(await set("folders.add", work)).toMatchObject({ ok: true });
    expect(await set("permissions.ceiling", "auto")).toEqual({ ok: true });
    expect(await set("permissions.default", "ask")).toEqual({ ok: true });
    expect(await set("assistant-answers", "chat")).toEqual({ ok: true });
    expect((await state()).settings["folders.suggest-outside"]).toBe(false);
    expect(await set("folders.suggest-outside", "allow")).toEqual({ ok: true });
    expect(await set("terminal-input", "allow")).toEqual({ ok: true });
    expect(await set("setting-sources", "user")).toEqual({ ok: true });
    expect((await state()).settings["auto-update"]).toBe(true);
    expect(await set("auto-update", "deny")).toEqual({ ok: true });
    expect(await set("mcp.cli-servers", "allow")).toEqual({ ok: true });
    expect(await set("mcp.origins.add", "https://mcp.example.com/x")).toEqual({ ok: true });
    expect(await set("mcp.reads.add", "mcp__notes__search")).toEqual({ ok: true });
    await mkdir(join(dir, "profile"), { mode: 0o700 });
    expect(await set("claude-profile", join(dir, "profile"))).toMatchObject({ ok: true });
    await mkdir(join(dir, "second"), { mode: 0o700 });
    expect(await set("claude-profiles.add", `work=${join(dir, "second")}`)).toEqual({ ok: true });
    expect(await set("project-accounts.add", work)).toMatchObject({ ok: false });
    await mkdir(join(work, ".claude"));
    const env = { ANTHROPIC_AUTH_TOKEN: "SECRET" };
    await Bun.write(join(work, ".claude", "settings.json"), JSON.stringify({ env }));
    expect(await set("project-accounts.add", dir)).toMatchObject({ ok: false });
    const taken = await set("project-accounts.add", work);
    expect(taken).toMatchObject({ ok: true });
    expect(JSON.stringify(taken)).toContain("ANTHROPIC_AUTH_TOKEN (.claude/settings.json)");
    expect(JSON.stringify(taken)).not.toContain("SECRET");
    expect(await set("trusted-folders.add", dir)).toMatchObject({ ok: false });
    expect(await set("trusted-folders.add", work)).toMatchObject({ ok: true });
    const { settings } = await state();
    expect(settings).toMatchObject({
      folders: [work],
      "trusted-folders": [work],
      "folders.automatic": false,
      "project-accounts": [work],
      "permissions.ceiling": "auto",
      "permissions.default": "ask",
      "assistant-answers": "chat",
      "folders.suggest-outside": true,
      "terminal-input": true,
      "auto-update": false,
      "setting-sources": "user",
      "mcp.cli-servers": true,
      "mcp.cli-servers.choice": "on",
      "mcp.cli-skills": true,
      "mcp.origins": ["https://mcp.example.com"],
      "mcp.reads": ["mcp__notes__search"],
      "claude-profile": join(dir, "profile"),
      "claude-profiles": [`work=${join(dir, "second")}`],
    });
    expect(JSON.parse(cli(["config", "show", "--json"]).out)).toEqual(settings);
    expect(await set("claude-profiles.remove", `work=${join(dir, "second")}`)).toMatchObject({
      ok: true,
    });
    expect((await state()).settings["claude-profiles"]).toEqual([]);
    // Agents then run with that profile, whatever the shell or the service carries.
    expect((await context()).env.CLAUDE_CONFIG_DIR).toBe(join(dir, "profile"));
    expect(await set("permissions.ceiling", "read-only")).toMatchObject({ ok: false });
    expect(await set("permissions.default", "auto")).toEqual({ ok: true });
    expect(await set("permissions.ceiling", "ask")).toMatchObject({
      ok: true,
      note: expect.any(String),
    });
    expect((await state()).settings["permissions.default"]).toBe("ask");
    expect(await set("folders.remove", work)).toEqual({ ok: true });
    expect((await state()).settings.folders).toEqual([]);
  }, 20_000);

  test("abuse case: a setting it does not know, or a value a store refuses, changes nothing", async () => {
    const { set, call, state } = await open();
    const before = (await state()).settings;
    for (const [key, value] of [
      ["constructor", "x"],
      ["__proto__", "x"],
      ["secrets.set", "x"],
      ["mcp.commands.add", "sh -c evil"],
      ["folders.add", "relative"],
      ["folders.automatic", "yes"],
      ["folders.suggest-outside", "true"],
      ["folders.add", "/"],
      ["folders.add", home],
      ["permissions.ceiling", "root"],
      ["permissions.default", "full"],
      ["assistant-answers", "yes"],
      ["claude-profile", "../x"],
      ["claude-profiles.add", "work=../x"],
      ["claude-profiles.add", "/tmp"],
      ["claude-profiles.add", "default=/tmp"],
      ["claude-profiles.add", "a b=/tmp"],
      ["claude-profiles.remove", "nobody"],
      ["mcp.origins.add", "file:///etc"],
      ["mcp.reads.add", "Bash"],
      ["mcp.reads.add", "mcp__notes__delete_note"],
    ] as const)
      expect(await set(key, value)).toMatchObject({ ok: false, reason: expect.any(String) });
    expect((await call("/api/settings", { key: 1, value: [] })).status).toBe(400);
    expect((await call("/api/settings", null)).status).toBe(400);
    expect((await state()).settings).toEqual(before);
  }, 20_000);

  test("abuse case: without the token nothing is said or changed, and the page itself says nothing", async () => {
    await paired();
    const { base, token } = await open();
    for (const authorization of [
      "",
      "Bearer ",
      `Bearer ${token}x`,
      token,
      `Bearer ${"A".repeat(43)}`,
    ]) {
      for (const [path, method] of [
        ["api/state", "GET"],
        ["api/settings", "POST"],
        ["api/unpair", "POST"],
      ] as const) {
        const r = await fetch(`${base}${path}`, { method, headers: { authorization } });
        expect(r.status).toBe(401);
        expect(await r.text()).toBe("");
      }
    }
    // The token in the query, as a site might guess, is no token.
    expect((await fetch(`${base}api/state?token=${token}`)).status).toBe(401);
    const page = await fetch(base);
    const html = await page.text();
    expect(page.status).toBe(200);
    for (const secret of [token, home, "n1", TOKEN]) expect(html).not.toContain(`"${secret}"`);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(revoked).toEqual([]);
    expect(await Bun.file(join(home, "credentials.json")).exists()).toBe(true);
  }, 20_000);

  test("abuse case: a website that points its own name at 127.0.0.1 is refused, page included", async () => {
    const { base, token } = await open();
    for (const host of ["evil.example", `evil.example:${screen?.port}`, "127.0.0.1.evil.example"]) {
      const headers = { host, authorization: `Bearer ${token}` };
      expect((await fetch(base, { headers })).status).toBe(403);
      expect((await fetch(`${base}api/state`, { headers })).status).toBe(403);
    }
    expect(
      (
        await fetch(`${base}api/state`, {
          headers: { host: "localhost:9", authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(200);
  });

  test.if(process.platform === "linux")(
    "abuse case: another account's program is refused even with the token",
    async () => {
      const other = (process.getuid?.() ?? 0) + 1;
      const first = await open({ peer: async () => other });
      expect((await first.call("/api/state")).status).toBe(403);
      expect((await fetch(first.base)).status).toBe(403);
      screen?.stop();
      const unknown = await open({ peer: async () => undefined });
      expect((await unknown.call("/api/state")).status).toBe(403);
      screen?.stop();
      // Who ran sudo, whose browser or ssh tunnel it is.
      const sudo = await open({ peer: async () => other, alsoUids: [other] });
      expect((await sudo.call("/api/state")).status).toBe(200);
    },
  );

  test("abuse case: another address of this computer is refused, whatever account the port says", async () => {
    const said: string[] = [];
    // The account check alone would pass: the port is the browser's own.
    const { token } = await open({
      peer: async () => process.getuid?.(),
      log: (l) => said.push(l),
    });
    const ask = async (from: string) => {
      const proc = Bun.spawn([
        "curl",
        ...["-s", "-o", "/dev/null", "-w", "%{http_code}", "--interface", from],
        ...["-H", `Authorization: Bearer ${token}`, `http://127.0.0.1:${screen?.port}/api/state`],
      ]);
      return new Response(proc.stdout).text();
    };
    expect(await ask("127.0.0.1")).toBe("200");
    if (process.platform !== "linux") return;
    expect(await ask("127.0.0.2")).toBe("403");
    expect(said).toEqual(["Turned a request away: it came from another address."]);
  });

  test("abuse case: the link a browser is started with opens the page once, and never holds its token", async () => {
    const said: string[] = [];
    const { base, token, call } = await open({ log: (l) => said.push(l) });
    const link = screen?.openLink() ?? "";
    expect(link).not.toContain(token);
    const code = link.split("#open.")[1] ?? "";
    const enter = (body: unknown) =>
      fetch(`${base}api/open`, { method: "POST", body: JSON.stringify(body) });
    for (const bad of [{}, { code: "" }, { code: 1 }, { code: `${code}x` }, null])
      expect((await enter(bad)).status).toBe(401);
    expect(await (await enter({ code })).json()).toEqual({ token });
    expect((await enter({ code })).status).toBe(401);
    // The code is not the token.
    const asToken = { authorization: `Bearer ${code}` };
    expect((await call("/api/state", undefined, asToken)).status).toBe(401);
    expect(said.join("\n")).toContain("its link was used already");
    expect(said.join("\n")).not.toContain(token);
  });

  test("abuse case: a request for the link's code held half-sent gets nothing once it is used", async () => {
    const { base } = await open();
    const code = (screen?.openLink() ?? "").split("#open.")[1] ?? "";
    const body = JSON.stringify({ code });
    let answer = "";
    const held = await Bun.connect({
      hostname: "127.0.0.1",
      port: screen?.port ?? 0,
      socket: {
        data: (_s, data) => {
          answer += data.toString();
        },
      },
    });
    held.write(
      `POST /api/open HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: ${body.length}\r\n\r\n${body[0]}`,
    );
    await Bun.sleep(100);
    expect((await fetch(`${base}api/open`, { method: "POST", body })).status).toBe(200);
    held.write(body.slice(1));
    await until(() => answer.includes("\r\n\r\n"), 5000);
    held.end();
    expect(answer).toStartWith("HTTP/1.1 401");
    expect(answer).not.toContain("token");
  });

  test("changes from the page are told in the terminal, without an address's secret", async () => {
    const said: string[] = [];
    const { set, state } = await open({ log: (l) => said.push(l) });
    await set("permissions.ceiling", "auto");
    await set("mcp.origins.add", "https://mcp.example.com/?key=SECRET");
    await set("permissions.default", "full");
    expect(said).toContain("Changed from the page: permissions.ceiling auto");
    expect(said).toContain("Changed from the page: mcp.origins.add https://mcp.example.com");
    // Taking one out tells no more than putting it in.
    const command = ["npx", "srv", "--key", "SECRET"];
    expect(cli(["--env", "dev", "mcp", "allow", "--", ...command]).code).toBe(0);
    const [listed = ""] = (await state()).settings["mcp.commands"] as string[];
    expect(await set("mcp.commands.remove", listed)).toEqual({ ok: true });
    expect(await set("mcp.origins.remove", "https://mcp.example.com/?key=SECRET")).toEqual({
      ok: true,
    });
    expect(said).toContain("Changed from the page: mcp.commands.remove");
    expect(said).toContain("Changed from the page: mcp.origins.remove https://mcp.example.com");
    expect(said.join("\n")).not.toContain("SECRET");
    expect(said.join("\n")).not.toContain("permissions.default");
  });

  test("abuse case: a profile folder another account could fill is refused, and checked again at start", async () => {
    const { set } = await open();
    expect(await set("claude-profile", join(dir, "later"))).toMatchObject({
      ok: false,
      reason: expect.stringContaining("does not exist"),
    });
    const shared = join(dir, "shared");
    await mkdir(shared);
    await chmod(shared, 0o777);
    for (const folder of [shared, join(shared, "in")]) {
      await mkdir(folder, { recursive: true });
      expect(await set("claude-profile", folder)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("can be changed by other accounts"),
      });
    }
    const own = join(dir, "own");
    await mkdir(own, { mode: 0o700 });
    expect(await set("claude-profile", own)).toMatchObject({ ok: true });
    await chmod(own, 0o777);
    await paired();
    const r = cli(["--env", "dev", "run"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("The Claude Code profile cannot be used");
    // The same when the shell or the service's unit names it.
    expect(await set("claude-profile", "default")).toMatchObject({ ok: true });
    for (const args of [["run"], ["service", "install"]]) {
      const named = cli(["--env", "dev", ...args], { CLAUDE_CONFIG_DIR: own });
      expect(named.code).toBe(1);
      expect(named.err).toContain("The Claude Code profile cannot be used");
    }
  }, 20_000);

  test("abuse case: a profile's settings another account could change are refused, links followed", async () => {
    const { set } = await open();
    const own = join(dir, "own");
    const shared = join(dir, "shared");
    await mkdir(own, { mode: 0o700 });
    await mkdir(shared);
    await chmod(shared, 0o777);
    const settings = join(own, "settings.json");
    const choose = () => set("claude-profile", own);
    await writeFile(settings, "{}", { mode: 0o600 });
    expect(await choose()).toMatchObject({ ok: true });
    await chmod(settings, 0o666);
    expect(await choose()).toMatchObject({ ok: false, reason: expect.stringContaining(settings) });
    await rm(settings);
    await writeFile(join(shared, "dotfile.json"), "{}", { mode: 0o600 });
    await symlink(join(shared, "dotfile.json"), settings);
    expect(await choose()).toMatchObject({ ok: false, reason: expect.stringContaining(shared) });
    // A group nobody else is in, as Debian and Ubuntu give each account, is not another account.
    await rm(settings);
    await writeFile(settings, "{}");
    await chmod(settings, 0o664);
    const alone =
      Bun.spawnSync(["sh", "-c", 'getent group "$(id -g)" | cut -d: -f1,4'])
        .stdout.toString()
        .trim() === `${userInfo().username}:`;
    expect(await choose()).toMatchObject({ ok: alone });
    // An access list that lets someone else write shows the same mode.
    if (Bun.which("setfacl")) {
      const listed = Bun.spawnSync(["setfacl", "-m", "u:65534:rw", settings]);
      // A file system without access lists has none to see.
      if (listed.exitCode === 0) expect(await choose()).toMatchObject({ ok: false });
    }
  });

  test("abuse case: what another account could still make, or any entry that names commands, is refused", async () => {
    const { set } = await open();
    const own = join(dir, "own");
    const sticky = join(dir, "sticky");
    const open777 = join(dir, "open");
    await mkdir(own, { mode: 0o700 });
    await mkdir(join(sticky, "dots"), { recursive: true });
    await chmod(sticky, 0o1777);
    await mkdir(join(open777, "dots"), { recursive: true, mode: 0o755 });
    await chmod(open777, 0o777);
    const refused = async (why: string) =>
      expect(await set("claude-profile", own)).toMatchObject({
        ok: false,
        reason: expect.stringContaining(why),
      });
    const settings = join(own, "settings.json");
    // As /tmp after a restart: the file it leads to is gone, and anyone can make it.
    await symlink(join(sticky, "settings.json"), settings);
    await refused("other accounts could make it");
    await rm(settings);
    // `..` after a link leaves the folder linked to, not the one the link is in.
    await symlink(join(open777, "dots"), join(own, "dots"));
    await symlink("dots/../settings.json", settings);
    await refused(open777);
    await rm(settings);
    await rm(join(own, "dots"));
    await mkdir(join(own, "hooks"), { mode: 0o700 });
    // One the CLI may come to have is checked like those known.
    const names = [".claude.json", "CLAUDE.md", "plugins", "skills", "later", "hooks/check.sh"];
    for (const name of names) {
      const entry = join(own, name);
      if (name.includes(".")) await writeFile(entry, "{}");
      else await mkdir(entry);
      await chmod(entry, 0o777);
      await refused(entry);
      await rm(entry, { recursive: true });
    }
    expect(await set("claude-profile", own)).toMatchObject({ ok: true });
    expect(await set("claude-profile", "default")).toMatchObject({ ok: true });

    // At start: a named profile that is not there yet, and the default one.
    await paired();
    const late = cli(["--env", "dev", "run"], { CLAUDE_CONFIG_DIR: join(sticky, "cc") });
    expect(late.code).toBe(1);
    expect(late.err).toContain("other accounts could make it");
    for (const name of [".claude/settings.json", ".claude.json"]) {
      const file = join(dir, name);
      await mkdir(join(dir, ".claude"), { recursive: true, mode: 0o700 });
      await writeFile(file, "{}");
      await chmod(file, 0o666);
      const byDefault = cli(["--env", "dev", "run"]);
      expect(byDefault.code).toBe(1);
      expect(byDefault.err).toContain(file);
      await rm(file);
    }
  }, 20_000);

  test("abuse case: a relative profile is the one named here, not one in a project's folder", async () => {
    const env = { HOME: dir, DEVPIT_NODE_HOME: home, CLAUDE_CONFIG_DIR: ".claude" };
    const ctx = await createContext(env, undefined, undefined, "dev");
    expect(ctx.env.CLAUDE_CONFIG_DIR).toBe(join(process.cwd(), ".claude"));
    const empty = await createContext(
      { ...env, CLAUDE_CONFIG_DIR: "" },
      undefined,
      undefined,
      "dev",
    );
    expect(childEnv(empty.env)).not.toHaveProperty("CLAUDE_CONFIG_DIR");
  });

  test("a choice changed while the node was stopped is logged at its next start, and one it cannot read is told", async () => {
    const { ctx, set } = await open();
    const lines: string[] = [];
    const logger = streamLogger((line) => lines.push(line));
    await new ChoiceLog(ctx, logger).look();
    expect(lines).toEqual([]);
    expect(await set("assistant-answers", "allow")).toMatchObject({ ok: true });
    await new ChoiceLog(ctx, logger).look();
    expect(lines.join("\n")).toMatch(/choice="?assistant-answers"? .*reads/);
    // One file the node refuses hides no other choice.
    lines.length = 0;
    await set("mcp.cli-servers", "allow");
    await chmod(ctx.paths.mcpCommands, 0o666);
    await set("terminal-input", "allow");
    const log = new ChoiceLog(ctx, logger);
    await log.look();
    await log.look();
    const said = lines.join("\n");
    expect(said.match(/cannot be read/g)?.length).toBe(4);
    expect(said).toMatch(/choice="?terminal-input"? .*true/);
  });

  test("the account of a connection is read from its own live row only", () => {
    const row = (local: string, remote: string, state: string, uid: number) =>
      `   1: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 12345 1`;
    const table = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      row("0100007F:1F90", "0100007F:C350", "01", 1),
      row("0100007F:C350", "0100007F:1F90", "06", 0),
      row("0200007F:C350", "0100007F:1F90", "01", 2),
      row("0100007F:C350", "0100007F:1F90", "01", 1001),
    ].join("\n");
    expect(uidInTable(table, 50_000, 8080)).toBe(1001);
    expect(uidInTable(table, 50_001, 8080)).toBeUndefined();
    expect(uidInTable("", 50_000, 8080)).toBeUndefined();
    const mapped = "0000000000000000FFFF00000100007F";
    expect(uidInTable(row(`${mapped}:C350`, `${mapped}:1F90`, "01", 7), 50_000, 8080)).toBe(7);
  });

  test("it listens on 127.0.0.1 only", async () => {
    await open();
    const outside = Object.values(networkInterfaces())
      .flat()
      .filter((i) => i && !i.internal && i.family === "IPv4")
      .map((i) => i?.address);
    for (const address of outside)
      await expect(
        fetch(`http://${address}:${screen?.port}/`, { signal: AbortSignal.timeout(2000) }),
      ).rejects.toThrow();
  }, 20_000);

  test("the language and theme chosen on the page are there at its next start, and begin as the web's", async () => {
    const first = await open();
    const html = async (base: string) => (await fetch(base)).text();
    expect(await html(first.base)).toContain('<html lang="en" data-theme="dark">');
    const choose = async (look: unknown) => (await first.call("/api/look", look)).json();
    expect(await choose({ lang: "pt-BR", theme: "light" })).toMatchObject({ ok: true });
    for (const bad of [{ lang: "xx", theme: "dark" }, { lang: '"><script>', theme: "dark" }, {}])
      expect(await choose(bad)).toMatchObject({ ok: false });
    screen?.stop();
    const second = await open();
    expect(await html(second.base)).toContain('<html lang="pt-BR" data-theme="light">');
    // A file it cannot read costs the choice, never the page.
    await writeFile(join(home, "page.json"), "{", { mode: 0o600 });
    expect(await html(second.base)).toContain('<html lang="en" data-theme="dark">');
  });

  test("the page brings all it is drawn with: nothing is asked of another address", async () => {
    const { base } = await open();
    const page = await fetch(base);
    const html = await page.text();
    const asked = [...html.matchAll(/(?:src: ?|href: ?|src=|url\()"?(\/[a-z0-9-]+\.[a-z0-9]+)/g)];
    const files = [...new Set(asked.map(([, path = ""]) => path))];
    expect(files.sort()).toEqual(["/figure.webp", "/inter.woff2", "/mark.png"]);
    for (const path of files) {
      const file = await fetch(new URL(path, base));
      expect(file.status).toBe(200);
      expect((await file.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    }
    expect(html).not.toMatch(/(?:src|href)="https?:|@import|url\("?https?:/);
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("font-src 'self'; img-src 'self'; connect-src 'self'");
    expect(csp).not.toContain("http");
  });

  test("a pairing that fails says which kind of failure it is, for the page's own words", async () => {
    const { call, state } = await open();
    await call("/api/pair", { cloud: "http://127.0.0.1:1" });
    let shown = await state();
    while (!shown.pairing?.error) shown = await state();
    expect(shown.pairing).toMatchObject({ why: "unreachable" });
  }, 20_000);

  test("it closes by itself when no page uses it", async () => {
    const { base } = await open({ idleMs: 200 });
    await screen?.closed;
    await expect(fetch(base)).rejects.toThrow();
  });
});

describe("unpair", () => {
  test("revokes the token with the cloud, then deletes it and the key", async () => {
    await paired();
    for (const file of ["approvals.json", "approval-keys.json"])
      await writeFile(join(home, file), "{}", { mode: 0o600 });
    const { call, state } = await open();
    expect(await (await call("/api/unpair", {})).json()).toEqual({
      ok: true,
      revoked: true,
      running: false,
      unsure: 0,
    });
    expect(revoked).toEqual([{ auth: `Bearer ${TOKEN}` }]);
    for (const file of ["credentials.json", "node-key.pem", "approvals.json", "approval-keys.json"])
      expect(await Bun.file(join(home, file)).exists()).toBe(false);
    expect((await state()).paired).toBe(false);
    expect(await (await call("/api/unpair", {})).json()).toMatchObject({ ok: false });
  });

  test("a cloud that cannot revoke it, or is gone, never keeps the node paired; the operator is told", async () => {
    await paired();
    revokeStatus = 429;
    const ctx = await context();
    expect(await unpairNode(ctx)).toMatchObject({
      ended: { revoked: false, reason: "the cloud answered 429" },
    });
    expect(await Bun.file(join(home, "credentials.json")).exists()).toBe(false);
    await paired();
    cloud.stop(true);
    const r = cli(["--env", "dev", "unpair"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Unpaired (node n1)");
    expect(r.err).toContain("could not be reached");
    expect(r.out + r.err).not.toContain("SECRET");
    expect(cli(["--env", "dev", "unpair"]).code).toBe(1);
  }, 20_000);

  test.if(Bun.which("tmux") !== null)(
    "abuse case: sessions an unpair cut short left running end with the next one",
    async () => {
      const ctx = await context();
      const { Tmux, tmuxSocketFor } = await import("@devpit/node-core");
      const tmux = new Tmux(tmuxSocketFor(ctx.paths.home), join(ctx.paths.home, "tmux.conf"));
      const command = ["sleep", "60"];
      await tmux.newSession({ name: "dp-left", cwd: dir, env: {}, command });
      // Where this computer has it: Homebrew's is not in /usr/bin.
      const PATH = `${dirname(Bun.which("tmux") as string)}:/usr/bin:/bin`;
      const r = cli(["--env", "dev", "unpair"], { PATH });
      expect(r.code).toBe(1);
      expect(r.err).toContain("1 session(s) it had left were ended");
      expect(await tmux.list()).toEqual([]);
    },
    20_000,
  );

  test.if(Bun.which("tmux") !== null && process.platform === "linux")(
    "abuse case: an unpair while tmux is stuck ends what runs all the same, and says it is not sure",
    async () => {
      const ctx = await context();
      const { Tmux, tmuxSocketFor } = await import("@devpit/node-core");
      const tmux = new Tmux(tmuxSocketFor(ctx.paths.home), join(ctx.paths.home, "tmux.conf"));
      const folder = join(ctx.paths.sessions, "left");
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await tmux.newSession({
        name: "dp-left",
        cwd: dir,
        env: { DEVPIT_SESSION_DIR: folder },
        command: ["sleep", "60"],
      });
      const pid = (await tmux.panes())?.get("dp-left")?.pid as number;
      const stat = await Bun.file(`/proc/${pid}/stat`).text();
      const server = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      process.kill(server, "SIGSTOP");
      try {
        expect(await unpairNode(ctx, 300)).toMatchObject({ sessions: 0, unsure: 1 });
        // Ended; the tmux that would collect it is the one that is stopped.
        expect(await Bun.file(`/proc/${pid}/stat`).text()).toContain(") Z ");
        // Kept, so the next one finds it.
        expect(await readdir(ctx.paths.sessions)).toEqual(["left"]);
      } finally {
        process.kill(server, "SIGCONT");
      }
      expect(await unpairNode(ctx, 300)).toMatchObject({ sessions: 1, unsure: 0 });
      expect(await tmux.list()).toEqual([]);
    },
    60_000,
  );

  test.if(Bun.which("tmux") !== null && process.platform === "linux")(
    "abuse case: an unpair ends a session tmux lost, and spares a dead pane's old pid",
    async () => {
      const ctx = await context();
      const { Tmux, tmuxSocketFor } = await import("@devpit/node-core");
      const tmux = new Tmux(tmuxSocketFor(ctx.paths.home), join(ctx.paths.home, "tmux.conf"));
      const folder = join(ctx.paths.sessions, "lost");
      await mkdir(folder, { recursive: true, mode: 0o700 });
      // Not a session's: any program of one can make it.
      await mkdir(join(ctx.paths.sessions, "x y"));
      const env = { ...process.env, DEVPIT_SESSION_DIR: folder };
      const lost = Bun.spawn(["sleep", "60"], { env, detached: true });
      const stranger = Bun.spawn(["sleep", "60"], { detached: true });
      await tmux.newSession({ name: "dp-dead", cwd: dir, env: {}, command: ["true"] });
      const panes = spyOn(Tmux.prototype, "panes").mockResolvedValue(
        new Map([["dp-dead", { dead: true, pid: stranger.pid }]]),
      );
      try {
        expect(await unpairNode(ctx, 300)).toMatchObject({ sessions: 2, unsure: 0 });
        expect(await lost.exited).not.toBe(0);
        expect(stranger.killed).toBe(false);
        expect(() => process.kill(stranger.pid, 0)).not.toThrow();
        expect(await readdir(ctx.paths.sessions)).toEqual(["x y"]);
      } finally {
        panes.mockRestore();
        stranger.kill();
        lost.kill();
      }
    },
    30_000,
  );

  test("abuse case: an unpair after one cut short waits for the node still stopping too", async () => {
    const ctx = await context();
    await mkdir(home, { recursive: true, mode: 0o700 });
    const running = await holdInstance(home);
    if (typeof running === "string") throw new Error(running);
    try {
      expect(await unpairNode(ctx, 300)).toEqual({ running: true, sessions: 0, unsure: 0 });
    } finally {
      await running.release();
    }
    expect(await unpairNode(ctx, 300)).toEqual({ running: false, sessions: 0, unsure: 0 });
  });

  test("abuse case: a node running in a terminal stops when unpaired, though the cloud kept its token", async () => {
    await paired();
    revokeStatus = 500;
    const env = { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" };
    const node = Bun.spawn([process.execPath, main, "--env", "dev", "run"], {
      env,
      stderr: "ignore",
    });
    try {
      const status = () => cli(["--env", "dev", "status", "--json"]).out;
      await until(() => status().includes('"running":true'), 15_000);
      // Not spawnSync: the cloud answers from this very process.
      const unpairing = Bun.spawn([process.execPath, main, "--env", "dev", "unpair"], {
        env,
        stdout: "ignore",
        stderr: "pipe",
      });
      const err = await new Response(unpairing.stderr).text();
      expect(await unpairing.exited).toBe(0);
      expect(err).toContain("the cloud answered 500");
      expect(err).not.toContain("still running");
      expect(await node.exited).toBe(0);
    } finally {
      node.kill("SIGKILL");
    }
  }, 40_000);
});

describe("config and pair --screen", () => {
  test("config set takes a folder relative to the shell, and refuses with the reason", async () => {
    await mkdir(join(dir, "app"));
    expect(cli(["config", "set", "folders.add", "app"]).code).toBe(0);
    expect(cli(["config", "show"]).out).toContain(join(dir, "app"));
    const refused = cli(["config", "set", "permissions.default", "full"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("cannot go past the ceiling");
    expect(cli(["config", "set", "nothing", "x"]).err).toContain("folders.add");
    expect(cli(["config", "set"]).code).toBe(2);
  }, 20_000);

  test("pair --screen prints the code and the page's link, and serves the same pairing", async () => {
    const proc = Bun.spawn(
      [
        process.execPath,
        main,
        "--env",
        "dev",
        "pair",
        "--screen",
        "--cloud",
        `http://127.0.0.1:${cloud.port}`,
      ],
      {
        env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    let out = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) out += decoder.decode(chunk);
    })();
    await until(() => out.includes("WDJB-MJHT"), 10_000);
    const url = /http:\/\/127\.0\.0\.1:\d+\/#\S+/.exec(out)?.[0] ?? "";
    const [base = "", token = ""] = url.split("#");
    const r = await fetch(`${base}api/state`, { headers: { authorization: `Bearer ${token}` } });
    expect(((await r.json()) as Shown).pairing?.code).toBe("WDJB-MJHT");
    approved = true;
    await until(() => out.includes("Paired as node n1."), 10_000);
    expect(out).not.toContain("SECRET");
    expect(JSON.parse(await readFile(join(home, "credentials.json"), "utf8")).nodeId).toBe("n1");
    proc.kill("SIGINT");
    expect(await proc.exited).toBe(0);
  }, 30_000);

  test.if(process.platform !== "win32")(
    "pair --open opens the approval link in the browser, and ends once paired",
    async () => {
      const bin = join(dir, "bin");
      for (const name of ["xdg-open", "open"])
        await fakeBin(bin, name, `echo "$@" >> ${join(dir, "opened")}`);
      const run = (extra: Record<string, string>) =>
        Bun.spawn(
          [process.execPath, main, "--env", "dev", "pair", "--open", "--force"].concat(
            "--cloud",
            `http://127.0.0.1:${cloud.port}`,
          ),
          {
            env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...extra },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
      complete = true;
      approved = true;
      const proc = run({ DISPLAY: ":0" });
      expect(await proc.exited).toBe(0);
      const out = await new Response(proc.stdout).text();
      expect(out).toContain("WDJB-MJHT");
      expect(out).toContain("http://127.0.0.1:5173/pair?code=WDJB-MJHT");
      expect(out).toContain("Paired as node n1.");
      const opened = () => readFile(join(dir, "opened"), "utf8").catch(() => "");
      await eventually(async () => (await opened()) !== "", 5000);
      expect(await opened()).toBe("http://127.0.0.1:5173/pair?code=WDJB-MJHT\n");
      // Over ssh nothing opens: the code and the link are there.
      const far = run({ DISPLAY: ":0", SSH_CONNECTION: "192.0.2.1 5000 192.0.2.2 22" });
      expect(await far.exited).toBe(0);
      expect(await new Response(far.stdout).text()).toContain("No browser to open here");
      expect((await opened()).trim().split("\n")).toHaveLength(1);
    },
    30_000,
  );
});
