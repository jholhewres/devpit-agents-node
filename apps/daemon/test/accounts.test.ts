import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AllowList,
  ClaudeProfiles,
  loadConfig,
  PermissionPolicy,
  SecretStore,
  streamLogger,
} from "@devpit/node-core";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { eventually } from "../../../packages/core/test/fake-cloud.ts";
import { Accounts } from "../src/accounts.ts";
import { commandOf } from "../src/command-words.ts";
import { type CommandContext, createContext } from "../src/context.ts";
import { EngineStore } from "../src/engines.ts";
import { commandOpensMore } from "../src/in-session.ts";
import { changeSetting, readSettings } from "../src/local-settings.ts";
import { type Screen, startScreen } from "../src/screen/server.ts";

const KEY = "key_SECRET_q8Yk3l2Vw9";
const GLM = { url: "https://api.example.com/anthropic", model: "big-1[1m]", fast: "small-1" };
let dir: string;
let ctx: CommandContext;
let accounts: Accounts;
let screen: Screen | undefined;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "devpit-accounts-")));
  await mkdir(join(dir, ".claude", "projects"), { recursive: true, mode: 0o700 });
  // Logged in where `in` is; a test answers unless `broken` is, and says the key it had.
  await fakeBin(
    join(dir, "bin"),
    "claude",
    `at="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$*" in
  --version) echo "2.1.358 (Claude Code)" ;;
  "auth status --json") [ -e "$at/who" ] && cat "$at/who" && exit 0; [ -e "$at/in" ] && echo '{"loggedIn":true}' || echo '{"loggedIn":false}' ;;
  "auth login") [ -e "$HOME/slow" ] && exec sleep 60; touch "$at/in" ;;
  -p*) echo "$*" >> "$HOME/asked"
    echo "\${CLAUDE_CONFIG_DIR-none}" > "$HOME/ran-in"
    [ -e "$HOME/said" ] && { cat "$HOME/said"; exit "$(cat "$HOME/code")"; }
    if [ -e "$HOME/broken" ]; then echo '{"is_error":true,"result":"${"long ".repeat(54)}401 bad key ${KEY}"}'; else echo '{"is_error":false,"result":"OK"}'; fi ;;
esac`,
  );
  ctx = await createContext(
    { HOME: dir, DEVPIT_NODE_HOME: join(dir, "node"), PATH: `${join(dir, "bin")}:/usr/bin:/bin` },
    () => {},
    () => {},
    "dev",
  );
  accounts = new Accounts(ctx);
});
afterEach(async () => {
  accounts.cancelLogin();
  screen?.stop();
  screen = undefined;
  await rm(dir, { recursive: true, force: true });
});
/** A login of nobody's, as Claude Code's own status tells one. */
const loginIn = async (folder: string, email: string, orgName: string, more = {}) =>
  writeFile(
    join(dir, folder, "who"),
    JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      email,
      orgName,
      orgId: "org-9",
      ...more,
    }),
  );
const settingsOf = async (folder: string) =>
  JSON.parse(await readFile(join(dir, folder, "settings.json"), "utf8"));

describe("the accounts of this computer", () => {
  test("one is made in a folder of its own, and is ready once the person logs in", async () => {
    expect(await accounts.list()).toMatchObject([{ name: "", isDefault: true, state: "login" }]);
    expect(await accounts.add("Conta são João")).toEqual({ ok: true, name: "Conta-sao-Joao" });
    expect((await stat(join(dir, ".claude-conta-sao-joao"))).mode & 0o777).toBe(0o700);
    expect((await accounts.list())[1]).toMatchObject({ name: "Conta-sao-Joao", state: "login" });
    expect(await accounts.startLogin("Conta-sao-Joao")).toMatchObject({ ok: true });
    await eventually(async () => accounts.loginNow()?.state === "done");
    const [first, made] = await accounts.list();
    expect([first?.state, made?.state]).toEqual(["login", "ready"]);
  });

  test("the security notes are read once for an account, and what the CLI kept there stays", async () => {
    await accounts.add("Work");
    const notes = async () => (await accounts.list()).map((each) => each.notes);
    expect(await notes()).toEqual([true, true]);
    // The default account keeps it beside its folder, not in it.
    const mine = join(dir, ".claude.json");
    await writeFile(mine, JSON.stringify({ projects: { "/a": { x: 1 } } }), { mode: 0o600 });
    await chmod(dir, 0o755);
    expect(await accounts.readNotes("Work")).toMatchObject({ ok: true });
    expect(await notes()).toEqual([true, undefined]);
    expect(await accounts.readNotes("")).toMatchObject({ ok: true });
    expect(await notes()).toEqual([undefined, undefined]);
    expect(JSON.parse(await readFile(mine, "utf8"))).toEqual({
      projects: { "/a": { x: 1 } },
      hasCompletedOnboarding: true,
    });
    // The home stays as open as it was.
    expect((await stat(dir)).mode & 0o777).toBe(0o755);
    const work = join(dir, ".claude-work", ".claude.json");
    expect((await stat(work)).mode & 0o777).toBe(0o600);
    // One that cannot be read is not written over.
    await writeFile(work, "{ half", { mode: 0o600 });
    expect(await accounts.readNotes("Work")).toMatchObject({ ok: false });
    expect(await readFile(work, "utf8")).toBe("{ half");
    // Nor is a link: the CLI's own screens tell the person there.
    await rm(work);
    await symlink(mine, work);
    expect(await accounts.readNotes("Work")).toMatchObject({ ok: false });
    expect((await lstat(work)).isSymbolicLink()).toBe(true);
    expect(await accounts.readNotes("Other")).toMatchObject({ ok: false });
  });

  test("a login that is given up is ended", async () => {
    await writeFile(join(dir, "slow"), "");
    await accounts.startLogin("");
    expect(accounts.loginNow()?.state).toBe("waiting");
    accounts.cancelLogin();
    expect(accounts.loginNow()).toBeUndefined();
  });

  test("names, folders and addresses that will not do are refused, each saying why", async () => {
    await accounts.add("Work");
    for (const name of ["work", "", "default", "a/b"])
      expect(await accounts.add(name)).toMatchObject({ ok: false });
    expect(await accounts.add("Other", join(dir, ".claude-work"))).toMatchObject({ ok: false });
    expect(await accounts.add("Other", "relative")).toMatchObject({ ok: false });
    for (const url of ["http://api.example.com", "https://u:p@example.com", "ftp://x", "x"])
      expect(await accounts.setProvider("Work", { ...GLM, url, key: KEY })).toMatchObject({
        ok: false,
      });
    // Nothing is left of one that could not be made.
    expect(await accounts.addProvider("Fail", { ...GLM, url: "x", key: KEY })).toMatchObject({
      ok: false,
    });
    expect(await Bun.file(join(dir, ".claude-fail", "settings.json")).exists()).toBe(false);
    expect((await accounts.list()).map(({ name }) => name)).toEqual(["", "Work"]);
  });

  test("another provider's takes the main model for Opus and Sonnet, and keeps what else is there", async () => {
    await accounts.add("GLM");
    await writeFile(join(dir, ".claude-glm", "settings.json"), '{"theme":"x","env":{"A":"1"}}');
    expect(await accounts.setProvider("GLM", { ...GLM, key: KEY })).toMatchObject({ ok: true });
    const { theme, env } = await settingsOf(".claude-glm");
    expect(theme).toBe("x");
    expect(env).toEqual({
      A: "1",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_BASE_URL: GLM.url,
      ANTHROPIC_AUTH_TOKEN: KEY,
      ANTHROPIC_MODEL: GLM.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: GLM.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: GLM.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: GLM.fast,
    });
    expect((await stat(join(dir, ".claude-glm", "settings.json"))).mode & 0o777).toBe(0o600);
    // The key stays when it is not typed again, but never goes to another address.
    expect(await accounts.setProvider("GLM", GLM)).toMatchObject({ ok: true });
    const elsewhere = { ...GLM, url: "https://other.example.com" };
    expect(await accounts.setProvider("GLM", elsewhere)).toMatchObject({ ok: false });
    // Nor does anything else that was given for the first.
    const file = join(dir, ".claude-glm", "settings.json");
    const old = await settingsOf(".claude-glm");
    old.env.ANTHROPIC_CUSTOM_HEADERS = `x-api-key: ${KEY}`;
    await writeFile(file, JSON.stringify({ ...old, apiKeyHelper: "echo old" }));
    expect(await accounts.setProvider("GLM", { ...elsewhere, key: "new" })).toMatchObject({
      ok: true,
    });
    expect(await readFile(file, "utf8")).not.toMatch(/SECRET|apiKeyHelper|CUSTOM_HEADERS/);
  });

  test("abuse case: a settings.json that is a link, or no settings, is left as it is", async () => {
    await accounts.add("Work");
    const file = join(dir, ".claude-work", "settings.json");
    for (const text of ["[1]", `{"env": ${KEY}}`]) {
      await writeFile(file, text);
      const refused = await accounts.setProvider("Work", { ...GLM, key: "new" });
      expect(refused).toEqual({ ok: false, reason: "Its settings.json cannot be read." });
      expect(JSON.stringify(await accounts.test("Work"))).not.toContain(KEY);
      expect(await readFile(file, "utf8")).toBe(text);
    }
    await rm(file);
    await writeFile(join(dir, "shared.json"), "{}");
    await symlink(join(dir, "shared.json"), file);
    expect(await accounts.setProvider("Work", { ...GLM, key: KEY })).toMatchObject({ ok: false });
    expect(await readFile(join(dir, "shared.json"), "utf8")).toBe("{}");
  });

  test("abuse case: a key is never told, not even when the provider says it", async () => {
    await accounts.addProvider("GLM", { ...GLM, key: KEY });
    await writeFile(join(dir, "broken"), "");
    const failed = await accounts.test("GLM");
    expect(failed).toMatchObject({ ok: false });
    expect(JSON.stringify([failed, await accounts.list()])).not.toContain(KEY.slice(0, 8));
    expect(await readFile(join(ctx.paths.home, "account-tests.json"), "utf8")).not.toContain(KEY);
    expect((await accounts.list())[1]).toMatchObject({ state: "failed" });
    await rm(join(dir, "broken"));
    expect(await accounts.test("GLM")).toMatchObject({ ok: true });
    expect((await accounts.list())[1]).toMatchObject({ state: "tested" });
    // Both models are asked, with nothing of the person's running.
    const asked = await readFile(join(dir, "asked"), "utf8");
    for (const model of [GLM.model, GLM.fast]) expect(asked).toContain(`--model ${model}`);
    // Changed, what was tested is another.
    await accounts.setProvider("GLM", { ...GLM, model: "big-2" });
    expect((await accounts.list())[1]).toMatchObject({ state: "untested" });
  });

  test("each says whose login it is, and two of the same login say so", async () => {
    await loginIn(".claude", "ana@example.com", "Example Org");
    for (const [folder, email, org] of [
      [".claude-personal", "Ana@example.com", "Example Org"],
      [".claude-other", "ana@example.com", "Second Org"],
      [".claude-loose", "bob@example.com", "Example Org"],
      [".claude-keyed", "eve@example.com", "Example Org"],
    ] as const) {
      await mkdir(join(dir, folder, "projects"), { recursive: true, mode: 0o700 });
      await loginIn(
        folder,
        email,
        org,
        folder === ".claude-keyed" ? { authMethod: "api_key" } : {},
      );
    }
    // A name of the person's, on the folder of another login: seen before it is made.
    expect(await accounts.lookFirst("personal", "~/.claude-personal")).toEqual({
      ok: true,
      opens: {
        folder: join(dir, ".claude-personal"),
        who: { email: "Ana@example.com", org: "Example Org" },
      },
    });
    await accounts.add("personal", join(dir, ".claude-personal"));
    await accounts.add("other", join(dir, ".claude-other"));
    await accounts.add("keyed", join(dir, ".claude-keyed"));
    const told = await accounts.logins();
    expect(told).toEqual({
      accounts: [
        { name: "", who: { email: "ana@example.com", org: "Example Org" }, same: ["personal"] },
        {
          name: "personal",
          who: { email: "Ana@example.com", org: "Example Org" },
          same: ["claude"],
        },
        { name: "other", who: { email: "ana@example.com", org: "Second Org" } },
        // Not a login of Claude's: whose it is was not told.
        { name: "keyed" },
      ],
      found: [
        {
          folder: join(dir, ".claude-loose"),
          who: { email: "bob@example.com", org: "Example Org" },
        },
      ],
    });
    expect((await accounts.list())[0]).toMatchObject({
      name: "",
      usual: "claude",
      isDefault: true,
    });
    expect(JSON.stringify(told)).not.toContain("org-9");
  });

  test("the name claude offers the account it opens, wherever that is kept", async () => {
    await loginIn(".claude", "ana@example.com", "Example Org");
    const who = { email: "ana@example.com", org: "Example Org" };
    const folder = join(dir, ".claude");
    expect(await accounts.lookFirst("Claude")).toEqual({ ok: true, opens: { folder, who } });
    expect(await accounts.add("main", folder)).toEqual({ ok: true, name: "main" });
    expect(await accounts.lookFirst("claude")).toEqual({
      ok: true,
      opens: { folder, who, account: "main" },
    });
    expect(await accounts.lookFirst("Work")).toEqual({ ok: true });
  });

  test("abuse case: whose login it is stays on the page: not in the cloud's list, a file or a log", async () => {
    await loginIn(".claude", "ana@example.com", "Example Org");
    await accounts.add("main", join(dir, ".claude"));
    const said: string[] = [];
    screen = startScreen(ctx, { log: (line) => said.push(line) });
    const [base = "", token = ""] = screen.url.split("#");
    const get = async (path: string, auth: string) =>
      (await fetch(new URL(path, base), { headers: { authorization: auth } })).text();
    expect(await get("/api/accounts/logins", `Bearer ${token}`)).toContain("ana@example.com");
    expect(await get("/api/accounts/logins", "Bearer x")).not.toContain("ana@example.com");
    const profiles = new ClaudeProfiles({
      path: ctx.paths.config,
      bin: () => join(dir, "bin", "claude"),
      env: ctx.env,
      logger: streamLogger((line) => said.push(line), "debug"),
    });
    const list = await profiles.list();
    expect(list.map(({ name }) => name)).toEqual(["main"]);
    const kept = await Promise.all(
      (await readdir(join(dir, "node"), { recursive: true, withFileTypes: true }))
        .filter((each) => each.isFile())
        .map((each) => readFile(join(each.parentPath, each.name), "utf8")),
    );
    for (const secret of ["ana@", "Example Org"])
      expect(
        JSON.stringify([said, list, kept, await get("/api/state", `Bearer ${token}`)]),
      ).not.toContain(secret);
    expect(JSON.stringify([said, list])).not.toContain(".claude");
  });

  test("another default keeps the one before, by a name; only what is no default goes", async () => {
    await accounts.add("Work");
    expect(await accounts.setDefault("Work")).toMatchObject({ ok: true });
    const config = await loadConfig(ctx.paths.config);
    expect(config.claudeConfigDir).toBe(join(dir, ".claude-work"));
    expect(Object.values(config.claudeProfiles ?? {})).toContain(join(dir, ".claude"));
    expect(await accounts.remove("Work")).toMatchObject({ ok: false });
    const [before] = (await accounts.list()).filter(({ isDefault }) => !isDefault);
    expect(await accounts.rename(before?.name ?? "", "Old")).toEqual({ ok: true, name: "Old" });
    expect(await accounts.remove("Old")).toMatchObject({ ok: true });
    expect((await accounts.list()).map(({ name }) => name)).toEqual(["Work"]);
    // Its folder stays, and is offered.
    expect(await accounts.found()).toEqual([join(dir, ".claude")]);
  });
});

describe("the engines of this computer", () => {
  let answer = 200;
  let openai: ReturnType<typeof Bun.serve>;
  beforeEach(() => {
    openai = Bun.serve({ port: 0, fetch: () => new Response("{}", { status: answer }) });
  });
  afterEach(() => openai.stop(true));

  test("a key OpenAI refuses is not kept; one it did not judge is, and it says so", async () => {
    const engines = new EngineStore(ctx, `http://127.0.0.1:${openai.port}/`);
    const secrets = new SecretStore(ctx.paths.secrets);
    answer = 401;
    expect(await engines.setCodexKey(KEY)).toMatchObject({ ok: false });
    expect(await secrets.names()).toEqual([]);
    answer = 500;
    expect(await engines.setCodexKey(KEY)).toMatchObject({ ok: true, note: expect.any(String) });
    answer = 200;
    expect(await engines.setCodexKey(` ${KEY}\n`)).toEqual({ ok: true });
    expect(await secrets.get("CODEX_API_KEY")).toBe(KEY);
    expect(await engines.setCodexKey("two words")).toMatchObject({ ok: false });
  });

  test("a Claude Code that lets a late check by is told", async () => {
    expect((await new EngineStore(ctx).list()).claude).not.toHaveProperty("late");
    await fakeBin(join(dir, "bin"), "claude", 'echo "2.1.294 (Claude Code)"');
    const { claude } = await new EngineStore(ctx).list();
    expect(claude).toMatchObject({ version: "2.1.294", late: true });
  });

  test("each says what it lacks, never a key", async () => {
    const engines = new EngineStore(ctx);
    expect((await engines.list()).codex.missing).toEqual(["program", "key"]);
    await fakeBin(join(dir, "bin"), "codex", 'echo "codex-cli 0.1.0"');
    expect(await engines.setOpenCodeKey("Open Router", KEY)).toMatchObject({ ok: false });
    expect(await engines.setOpenCodeKey("open-router", KEY)).toEqual({ ok: true });
    const now = await engines.list();
    expect(now.codex).toMatchObject({ version: "0.1.0", missing: ["version", "key"] });
    expect(now.opencode).toMatchObject({ providers: ["open-router"], missing: ["program"] });
    expect(JSON.stringify(now)).not.toContain(KEY);
    expect(await engines.removeKey("opencode", "open-router")).toEqual({ ok: true });
    // Only the engines' own keys go this way.
    await new SecretStore(ctx.paths.secrets).set("NOTES", "x");
    expect(await engines.removeKey("opencode", "../NOTES")).toMatchObject({ ok: false });
  });

  test("whether the person is logged in to a CLI is asked of it, and nothing more is told", async () => {
    const says = async (codex: string, openCode: string) => {
      for (const [name, asked, does, version] of [
        ["codex", "login status", codex, "codex-cli 0.177.4"],
        ["opencode", "auth list --standalone --format json", openCode, "opencode v2.6.7"],
      ] as const)
        await fakeBin(
          join(dir, "bin"),
          name,
          `[ "$*" = "${asked}" ] && { ls -A | wc -l >> '${dir}/beside'; ${does}; }\necho "${version}"`,
        );
      return new EngineStore(ctx).logins();
    };
    const of = (type: string) =>
      `echo '[{"id":"x","connections":[{"type":"${type}","name":"me@x"}]}]'; exit 0`;
    // Exactly this: neither the name nor the address each one says.
    const both = await says('echo "Logged in as me@x"; exit 0', of("oauth"));
    expect(both).toEqual({ codex: true, opencode: true });
    // Logged in to it, agents still need a key.
    expect((await new EngineStore(ctx).list()).codex.missing).toEqual(["key"]);
    const none = await says("echo Not logged in >&2; exit 1", of("env"));
    expect(none).toEqual({ codex: false, opencode: false });
    // What went wrong is no answer.
    expect(await says("echo broken config >&2; exit 1", "echo what; exit 0")).toEqual({});
    // Each ran in an empty folder, where no project brings anything.
    const beside = (await readFile(join(dir, "beside"), "utf8")).split("\n").map((n) => n.trim());
    expect(beside).toEqual(["0", "0", "0", "0", "0", "0", ""]);
  });

  test("a CLI updates itself, and what it could not do is told", async () => {
    const engines = new EngineStore(ctx);
    const codex = (rest: string) =>
      fakeBin(
        join(dir, "bin"),
        "codex",
        `[ "$1" = update ] && { ${rest}; }\necho "codex-cli $(cat '${dir}/v')"`,
      );
    await writeFile(join(dir, "v"), "0.1.0");
    await codex(`echo 0.177.4 > '${dir}/v'; exit 0`);
    expect(await engines.update("codex")).toEqual({ ok: true });
    await codex("echo no permission >&2; exit 1");
    expect(await engines.update("codex")).toMatchObject({
      reason: "The update did not work: no permission",
    });
    expect(await engines.update("rm")).toMatchObject({ ok: false });
  });
});

describe("what agents may do here", () => {
  test("one choice sets the level sessions have and the most they may have", async () => {
    expect((await readSettings(ctx))["access.unchosen"]).toEqual(["folders", "permissions"]);
    expect(await changeSetting(ctx, "permissions.level", "full")).toEqual({ ok: true });
    expect(await changeSetting(ctx, "folders.mode", "free")).toEqual({ ok: true });
    const now = await readSettings(ctx);
    expect(now).toMatchObject({
      "permissions.default": "full",
      "permissions.ceiling": "full",
      "folders.mode": "free",
      "access.unchosen": [],
    });
    for (const value of ["read-only", "x"])
      expect(await changeSetting(ctx, "permissions.level", value)).toMatchObject({ ok: false });
  });

  test("a level that is gone is asked about, and is the most careful until then", async () => {
    await writeFile(ctx.paths.permissions, '{"default":"read-only","ceiling":"read-only"}', {
      mode: 0o600,
    }).catch(async () => {
      await mkdir(ctx.paths.home, { recursive: true, mode: 0o700 });
      await writeFile(ctx.paths.permissions, '{"default":"read-only","ceiling":"read-only"}', {
        mode: 0o600,
      });
    });
    const now = await readSettings(ctx);
    expect(now["permissions.ceiling"]).toBe("ask");
    expect(now["access.unchosen"]).toEqual(["folders", "permissions", "outdated"]);
  });

  test("abuse case: what runs in a session opens nothing more by itself", async () => {
    const inside = { ...ctx, env: { ...ctx.env, DEVPIT_SESSION_ID: "s1" } };
    expect(await changeSetting(inside, "folders.mode", "free")).toMatchObject({ ok: false });
    for (const [key, value] of [
      ["permissions.level", "full"],
      ["permissions.ceiling", "full"],
      ["permissions.default", "auto"],
      ["assistant-answers", "chat"],
      ["terminal-input", "allow"],
      ["setting-sources", "all"],
      ["mcp.cli-servers", "allow"],
      ["mcp.cli-skills", "allow"],
      ["mcp.origins.add", "https://mcp.example.com"],
      ["claude-profile", dir],
      ["claude-profiles.remove", "work"],
      ["limits.sessions", "9999"],
    ] as const)
      expect(await changeSetting(inside, key, value)).toMatchObject({ ok: false });
    for (const line of [
      "permissions ceiling full",
      "mcp allow -- npx x",
      "mcp cli-servers allow",
      "mcp cli-skills allow",
      "secrets set X",
      "terminal input allow",
      "settings sources all",
      "screen",
      "pair --screen",
      "pair --force --cloud https://example.com",
      "login",
      "team enable --yes",
      "update --from /x --unsigned",
      "something-new",
      "service install",
      "service from-app",
    ])
      expect(await commandOpensMore(inside, line.split(" "))).toBe(true);
    // To take something back is never refused.
    expect(await changeSetting(inside, "permissions.level", "ask")).toEqual({ ok: true });
    for (const line of [
      ...["permissions ceiling ask", "status", "login --check", "team disable", "service status"],
    ])
      expect(await commandOpensMore(inside, line.split(" "))).toBe(false);
    expect(await changeSetting(inside, "limits.sessions", "1")).toMatchObject({ ok: true });
    await changeSetting(ctx, "permissions.level", "default");
    const list = new AllowList(ctx.paths.allowlist, ctx.paths.home);
    await list.load();
    expect(list.free).toBe(false);
    expect((await new PermissionPolicy(ctx.paths.permissions).get()).ceiling).toBe("default");
  });
});

test("a command line is taken apart with no shell", () => {
  expect(commandOf(`A=1 B='x y' npx -y "@a/b c" d\\ e '$(id)'`)).toEqual({
    argv: ["npx", "-y", "@a/b c", "d e", "$(id)"],
    env: { A: "1", B: "x y" },
  });
  for (const line of ["", "A=1", `x "y`, "x \\"]) expect(commandOf(line)).toBeUndefined();
});

test("the page changes accounts, keys and programs, and its log and answers hold no key", async () => {
  const said: string[] = [];
  screen = startScreen(ctx, { log: (line) => said.push(line) });
  const [base = "", token = ""] = screen.url.split("#");
  const answers: unknown[] = [];
  const call = async (path: string, body?: unknown, auth = `Bearer ${token}`) => {
    const answer = await fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: auth },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    // biome-ignore lint/suspicious/noExplicitAny: each answer has its own shape
    const told: any = answer.status === 401 ? 401 : await answer.json();
    answers.push(told);
    return told;
  };
  const made = { is: "new", name: "GLM", ...GLM, key: KEY };
  expect(await call("/api/accounts/provider", made, "Bearer x")).toBe(401);
  expect(await call("/api/accounts/provider", made)).toMatchObject({ ok: true });
  expect(await call("/api/accounts/test", { name: "GLM" })).toMatchObject({ ok: true });
  expect(await call("/api/accounts/test", {})).toMatchObject({ ok: false });
  const key = { engine: "opencode", provider: "openrouter", key: KEY };
  expect(await call("/api/engines/key", key)).toMatchObject({ ok: true });
  expect(await call("/api/secrets", { name: "NOTES", value: KEY })).toMatchObject({ ok: true });
  // A program is allowed only once its whole line was read back.
  const asked = await call("/api/mcp/command", { line: "npx  server" });
  expect(asked).toEqual({ ok: true, line: "-- npx server" });
  expect((await call("/api/state")).settings["mcp.commands"]).toEqual([]);
  await call("/api/mcp/command", { line: "npx  server", read: asked.line });
  const state = await call("/api/state");
  expect(state.settings["mcp.commands"]).toEqual(["-- npx server"]);
  expect(state.settings.secrets).toEqual(["NOTES", "OPENCODE_OPENROUTER_KEY"]);
  expect((await call("/api/accounts")).accounts).toHaveLength(2);
  expect(JSON.stringify([said, answers])).not.toContain(KEY);
}, 30_000);

describe.skipIf(process.platform === "win32" || !Bun.which("bash"))(
  "an account a command opens",
  () => {
    beforeEach(async () => {
      for (const rc of [".bashrc", ".bash_profile"])
        await writeFile(
          join(dir, rc),
          `glm() { ANTHROPIC_AUTH_TOKEN=${KEY} CLAUDE_CONFIG_DIR="$HOME/.claude-glm" claude --dangerously-skip-permissions "$@"; }
other() { CLAUDE_CONFIG_DIR="$HOME/.claude-other" claude "$@"; }
deaf() { claude; }
`,
        );
      for (const each of ["glm", "other"])
        await mkdir(join(dir, `.claude-${each}`), { mode: 0o700 });
      ctx.env.SHELL = Bun.which("bash") ?? "";
    });
    setDefaultTimeout(60_000);
    const configOf = () => loadConfig(ctx.paths.config);

    test("is kept once it opens Claude Code whole, and asked again when it changes", async () => {
      expect(await accounts.setCommand("Bad", "deaf", "", true)).toMatchObject({ ok: false });
      expect((await configOf()).claudeCommands).toBeUndefined();
      expect(await accounts.setCommand("My GLM", "glm", "", true)).toEqual({
        ok: true,
        name: "My-GLM",
      });
      const row = async () => (await accounts.list()).find(({ name }) => name === "My-GLM");
      expect(await row()).toMatchObject({
        state: "untested",
        folder: join(dir, ".claude-glm"),
        command: { line: "glm", args: "", skips: true },
      });
      expect(await accounts.test("My-GLM")).toEqual({ ok: true, name: "My-GLM" });
      expect(await row()).toMatchObject({ state: "tested" });
      expect(await accounts.setCommand("My-GLM", "other", "--model 'a b'", false)).toMatchObject({
        ok: true,
      });
      expect(await row()).toMatchObject({
        state: "untested",
        folder: join(dir, ".claude-other"),
        command: { line: "other", args: '--model "a b"', skips: false },
      });
    });

    test("a name that is a command of the person's offers it, and nothing of it runs", async () => {
      const rc = `glm() { touch "$HOME/ran"; }\nalias zed='touch "$HOME/ran"'\n`;
      for (const file of [".bashrc", ".bash_profile"]) await writeFile(join(dir, file), rc);
      await fakeBin(join(dir, "bin"), "mine", 'touch "$HOME/ran"');
      expect(await accounts.lookFirst("GLM")).toEqual({ ok: true, command: "glm" });
      expect(await accounts.lookFirst("zed")).toEqual({ ok: true, command: "zed" });
      expect(await accounts.lookFirst("mine")).toEqual({ ok: true, command: "mine" });
      // One of the system's, and what is no command's name, are only names.
      for (const name of ["ls", "test", "nobody-has-this", "$(touch ran)", "a;b"])
        expect(await accounts.lookFirst(name)).toEqual({ ok: true });
      expect(await Bun.file(join(dir, "ran")).exists()).toBe(false);
    });

    test("one that opens another folder than before says both, and waits for a yes", async () => {
      await loginIn(".claude-glm", "ana@example.com", "Example Org");
      await loginIn(".claude-other", "bob@example.com", "Second Org");
      await accounts.setCommand("main", "glm", "", true);
      expect((await accounts.logins()).accounts).toContainEqual({
        name: "main",
        who: { email: "ana@example.com", org: "Example Org" },
      });
      expect(await accounts.setCommand("main", "other", "", false, false)).toMatchObject({
        ok: false,
        moves: {
          from: { folder: join(dir, ".claude-glm"), who: { email: "ana@example.com" } },
          to: { folder: join(dir, ".claude-other"), who: { email: "bob@example.com" } },
        },
      });
      expect((await configOf()).claudeProfiles?.main).toBe(join(dir, ".claude-glm"));
      expect(await accounts.setCommand("main", "other", "", false, true)).toMatchObject({
        ok: true,
      });
      expect((await configOf()).claudeProfiles?.main).toBe(join(dir, ".claude-other"));
    });

    test("a failing test says why without the key, and says what a changed command needs", async () => {
      await accounts.setCommand("glm", "glm", "", true);
      await writeFile(join(dir, "broken"), "");
      const failed = await accounts.test("glm");
      expect(failed.ok).toBe(false);
      expect(JSON.stringify(failed)).toContain("401");
      expect(JSON.stringify([failed, await accounts.list()])).not.toContain(KEY.slice(0, 12));
      for (const rc of [".bashrc", ".bash_profile"]) await writeFile(join(dir, rc), "");
      expect(await accounts.test("glm")).toMatchObject({
        ok: false,
        reason: expect.stringContaining("No command of that name"),
      });
      expect(await readFile(ctx.paths.config, "utf8")).not.toContain(KEY);
    });

    const two = '"$HOME/.claude-two"';
    for (const [name, rc, folder, given = {}] of [
      ["alone", "", "none"],
      ["the app opened with another folder", "", "none", { CLAUDE_CONFIG_DIR: "/elsewhere" }],
      ["the shell sets another folder", `export CLAUDE_CONFIG_DIR=${two}`, ".claude-two"],
      ["an alias", `alias claude='CLAUDE_CONFIG_DIR=${two} claude'`, ".claude-two"],
      ["a function", `claude() { CLAUDE_CONFIG_DIR=${two} command claude "$@"; }`, ".claude-two"],
    ] as [string, string, string, object?][])
      test(`\`claude\` opens what it does in a new terminal: ${name}`, async () => {
        await mkdir(join(dir, ".claude-two"), { mode: 0o700 });
        for (const file of [".bashrc", ".bash_profile"])
          await writeFile(join(dir, file), `${rc}\n`);
        Object.assign(ctx.env, given);
        // The same folder may be another account's already.
        expect(await accounts.add("same", join(dir, ".claude"))).toMatchObject({ ok: true });
        expect(await accounts.setCommand("main", "claude", "", true)).toMatchObject({ ok: true });
        expect(await accounts.test("main")).toMatchObject({ ok: true });
        expect((await readFile(join(dir, "ran-in"), "utf8")).trim()).toBe(
          folder === "none" ? folder : join(dir, folder),
        );
      });

    test("`claude` by its whole path in an alias is refused, and says what to change", async () => {
      const rc = `alias claude='${join(dir, "bin", "claude")}'\n`;
      for (const file of [".bashrc", ".bash_profile"]) await writeFile(join(dir, file), rc);
      expect(await accounts.setCommand("main", "claude", "", true)).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not its whole path"),
      });
    });

    test("the answer of one with `verbose` on, a list, is understood", async () => {
      await accounts.setCommand("glm", "glm", "", true);
      const says = async (result: object, code = 0) => {
        await writeFile(join(dir, "said"), JSON.stringify([{ type: "system" }, result]));
        await writeFile(join(dir, "code"), `${code}`);
        return accounts.test("glm");
      };
      expect(await says({ type: "result", is_error: false, result: "OK" })).toMatchObject({
        ok: true,
      });
      const login = { type: "result", is_error: true, result: "Not logged in" };
      expect(await says(login, 1)).toEqual({ ok: false, reason: "Not logged in" });
      const broke = { type: "result", is_error: true, errors: ["It broke"] };
      expect(await says(broke, 1)).toEqual({ ok: false, reason: "It broke" });
      await writeFile(join(dir, "said"), "");
      expect(await accounts.test("glm")).toEqual({
        ok: false,
        reason: "Claude Code said nothing (code 1).",
      });
    });

    test("may be the default, be renamed and be removed", async () => {
      await accounts.setCommand("glm", "glm", "", true);
      expect(await accounts.setDefault("glm")).toMatchObject({ ok: true });
      expect(await accounts.list()).toMatchObject([
        { name: "glm", isDefault: true },
        { name: "claude", isDefault: false },
      ]);
      expect(await accounts.remove("glm")).toMatchObject({ ok: false });
      expect(await accounts.rename("glm", "zed")).toEqual({ ok: true, name: "zed" });
      const again = await createContext(
        { ...ctx.env },
        () => {},
        () => {},
        "dev",
      );
      expect(again.env).toMatchObject({
        CLAUDE_CONFIG_DIR: join(dir, ".claude-glm"),
        DEVPIT_ACCOUNT_PROGRAM: expect.stringContaining(join(ctx.paths.home, "commands", "zed")),
      });
      expect(await accounts.setDefault("claude")).toMatchObject({ ok: true });
      const back = await createContext(
        { ...again.env },
        () => {},
        () => {},
        "dev",
      );
      expect(back.env.DEVPIT_ACCOUNT_PROGRAM).toBeUndefined();
      expect(await accounts.remove("zed")).toMatchObject({ ok: true });
      expect(await configOf()).toMatchObject({ claudeCommands: {} });
      expect(await accounts.list()).toHaveLength(1);
    });

    test("shares a folder with another account and stays its own", async () => {
      await accounts.add("plain", join(dir, ".claude-glm"));
      await accounts.setCommand("glm", "glm", "", true);
      await accounts.setDefault("glm");
      expect((await accounts.list()).filter(({ isDefault }) => isDefault)).toMatchObject([
        { name: "glm" },
      ]);
      await accounts.setDefault("plain");
      expect((await accounts.list()).filter(({ isDefault }) => isDefault)).toMatchObject([
        { name: "plain" },
      ]);
    });
  },
);
