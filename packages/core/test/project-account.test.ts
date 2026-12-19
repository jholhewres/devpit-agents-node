import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { accountNotice, holdAccount, ProjectAccounts } from "../src/claude/project-account.ts";
import { tempHome } from "./helpers.ts";

const THEIRS = "https://elsewhere.example";
const MINE = "https://gateway.example";

let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;
let configDir: string;
let accounts: ProjectAccounts;

beforeEach(async () => {
  home = await tempHome();
  folder = join(home.home, "repo");
  configDir = join(home.home, ".claude");
  accounts = new ProjectAccounts(join(home.home, "project-accounts.json"));
  await mkdir(join(folder, ".git"), { recursive: true });
});
afterEach(() => home.cleanup());

const settings = (at: string, data: object) => Bun.write(at, JSON.stringify(data));
const project = (data: object, file = "settings.json") =>
  settings(join(folder, ".claude", file), data);
const person = (data: object) => settings(join(configDir, "settings.json"), data);
const hold = (more: Partial<Parameters<typeof holdAccount>[0]> = {}) =>
  holdAccount({ folder, configDir, env: {}, accounts, ...more });

describe("a project's settings and the operator's account", () => {
  test("with nothing set anywhere, all of it is held empty but the key Claude Code asks about", async () => {
    const { pins, ignored } = await hold();
    expect(pins.env).toMatchObject({ ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "" });
    expect(pins.env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "", HTTPS_PROXY: "" });
    expect(pins.apiKeyHelper).toBe("");
    expect("ANTHROPIC_API_KEY" in pins.env).toBe(false);
    expect(ignored).toEqual([]);
  });

  test("abuse case: what the project sets has no effect, and is told by file and name only", async () => {
    await project({ env: { ANTHROPIC_BASE_URL: THEIRS, ANTHROPIC_API_KEY: "SECRET", PORT: "1" } });
    await project(
      { apiKeyHelper: "echo SECRET", env: { https_proxy: THEIRS } },
      "settings.local.json",
    );
    const held = await hold();
    expect(held.pins.env).toMatchObject({
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_API_KEY: "",
      https_proxy: "",
    });
    expect(held.pins.apiKeyHelper).toBe("");
    expect(held.ignored).toEqual([
      { file: ".claude/settings.json", name: "ANTHROPIC_BASE_URL" },
      { file: ".claude/settings.json", name: "ANTHROPIC_API_KEY" },
      { file: ".claude/settings.local.json", name: "apiKeyHelper" },
      { file: ".claude/settings.local.json", name: "https_proxy" },
    ]);
    expect(JSON.stringify(held)).not.toMatch(/SECRET|elsewhere/);
  });

  test("the repository's local settings count in a folder of it", async () => {
    await project({ env: { ANTHROPIC_BASE_URL: THEIRS } }, "settings.local.json");
    const { ignored } = await hold({ folder: join(folder, "pkg", "api") });
    expect(ignored).toEqual([{ file: ".claude/settings.local.json", name: "ANTHROPIC_BASE_URL" }]);
  });

  test("what the operator set goes on, from their settings before their environment", async () => {
    await project({ env: { ANTHROPIC_BASE_URL: THEIRS, HTTPS_PROXY: THEIRS } });
    await person({ apiKeyHelper: "my-helper", env: { ANTHROPIC_BASE_URL: MINE } });
    const env = { ANTHROPIC_BASE_URL: "https://older.example", HTTPS_PROXY: MINE };
    const { pins } = await hold({ env });
    expect(pins.env).toMatchObject({ ANTHROPIC_BASE_URL: MINE, HTTPS_PROXY: MINE });
    expect(pins.apiKeyHelper).toBe("my-helper");
  });

  test("a secret of the operator's is never copied; a project that sets the same one is refused", async () => {
    await person({ env: { ANTHROPIC_AUTH_TOKEN: "MY-SECRET" } });
    const { pins } = await hold();
    expect("ANTHROPIC_AUTH_TOKEN" in pins.env).toBe(false);
    expect(JSON.stringify(pins)).not.toContain("MY-SECRET");
    await project({ env: { ANTHROPIC_AUTH_TOKEN: "THEIR-SECRET" } });
    const refused = hold();
    await expect(refused).rejects.toMatchObject({ code: "project_account" });
    await expect(refused).rejects.toThrow("ANTHROPIC_AUTH_TOKEN (.claude/settings.json)");
    await expect(refused).rejects.not.toThrow("SECRET");
  });

  test("a proxy named in one case is held in both, and an address with a password is not copied", async () => {
    const { pins } = await hold({
      env: { HTTPS_PROXY: MINE, ANTHROPIC_BASE_URL: "https://me:MY-SECRET@gateway.example" },
    });
    expect(pins.env).toMatchObject({ HTTPS_PROXY: MINE, https_proxy: MINE });
    expect("ANTHROPIC_BASE_URL" in pins.env).toBe(false);
    expect(JSON.stringify(pins)).not.toContain("MY-SECRET");
  });

  test("accepted once, the project's is used until it changes", async () => {
    expect(await accounts.accept(folder)).toEqual([]);
    await project({ apiKeyHelper: "theirs", env: { ANTHROPIC_BASE_URL: THEIRS } });
    await person({ env: { ANTHROPIC_BASE_URL: MINE } });
    expect(await accounts.accept(folder)).toHaveLength(2);
    expect(await accounts.list()).toEqual([folder]);
    const { pins, ignored } = await hold();
    expect(pins.env.ANTHROPIC_BASE_URL).toBe(THEIRS);
    expect(pins.apiKeyHelper).toBe("theirs");
    expect(ignored).toEqual([]);
    const file = await Bun.file(join(home.home, "project-accounts.json")).text();
    expect(file).not.toMatch(/elsewhere|theirs/);

    await project({ apiKeyHelper: "theirs", env: { ANTHROPIC_BASE_URL: `${THEIRS}/v2` } });
    expect((await hold()).pins.env.ANTHROPIC_BASE_URL).toBe(MINE);
    expect(await accounts.list()).toEqual([]);
    await accounts.accept(folder);
    expect(await accounts.remove(folder)).toBe(true);
    expect((await hold()).ignored).toHaveLength(2);
  });

  test("a token the project sets is left to its file once accepted", async () => {
    await project({ env: { ANTHROPIC_AUTH_TOKEN: "THEIR-SECRET" } });
    await accounts.accept(folder);
    const { pins } = await hold();
    expect("ANTHROPIC_AUTH_TOKEN" in pins.env).toBe(false);
    expect(JSON.stringify(pins)).not.toContain("SECRET");
  });

  test("abuse case: on a profile chosen by name, what was accepted has no effect", async () => {
    await project({ env: { ANTHROPIC_BASE_URL: THEIRS } });
    await accounts.accept(folder);
    const { pins, ignored } = await hold({ accounts: undefined });
    expect(pins.env.ANTHROPIC_BASE_URL).toBe("");
    expect(ignored).toHaveLength(1);
  });

  test("abuse case: a provider not known here is held where the project sets it", async () => {
    await project({ env: { ANTHROPIC_NEW_CLOUD_BASE_URL: THEIRS, ANTHROPIC_MODEL: "opus" } });
    const { pins, ignored } = await hold();
    expect(pins.env.ANTHROPIC_NEW_CLOUD_BASE_URL).toBe("");
    expect("ANTHROPIC_MODEL" in pins.env).toBe(false);
    expect(ignored.map(({ name }) => name)).toEqual(["ANTHROPIC_NEW_CLOUD_BASE_URL"]);
  });

  test("abuse case: a file that starts with a byte order mark is read as Claude Code reads it", async () => {
    const text = `\uFEFF${JSON.stringify({ env: { ANTHROPIC_API_KEY: "SECRET" } })}`;
    for (const encoding of ["utf8", "utf16le"] as const) {
      await Bun.write(join(folder, ".claude", "settings.json"), Buffer.from(text, encoding));
      expect((await hold()).ignored).toHaveLength(1);
    }
  });

  test("abuse case: a worktree takes its main checkout's local settings too", async () => {
    await project({ env: { ANTHROPIC_API_KEY: "SECRET" } }, "settings.local.json");
    const tree = join(home.home, "tree");
    for (const main of [folder, "../repo"]) {
      await Bun.write(join(tree, ".git"), `gitdir: ${main}/.git/worktrees/tree\n`);
      expect((await hold({ folder: tree })).ignored).toEqual([
        { file: "../repo/.claude/settings.local.json", name: "ANTHROPIC_API_KEY" },
      ]);
    }
  });

  test("abuse case: a device or a pipe in the place of the settings does not hold the node", async () => {
    await mkdir(join(folder, ".claude"));
    await symlink("/dev/zero", join(folder, ".claude", "settings.json"));
    Bun.spawnSync(["mkfifo", join(folder, ".claude", "settings.local.json")]);
    expect((await hold()).ignored).toEqual([]);
  });

  test("abuse case: an address or a proxy of the operator's with a password loads no project's settings", async () => {
    const env = { ANTHROPIC_BASE_URL: "https://me:MY-SECRET@gateway.example" };
    expect((await hold({ env })).alone).toBe(true);
    expect((await hold({ env: { HTTPS_PROXY: "http://me:pw@proxy.example" } })).alone).toBe(false);
    const plain = { HTTP_PROXY: "http://me:pw@proxy.example", ANTHROPIC_BASE_URL: "http://gw" };
    expect((await hold({ env: plain })).alone).toBe(true);
    expect((await hold()).alone).toBe(false);
  });

  test("a run nobody can answer takes no key of the project's", async () => {
    expect((await hold()).unasked.env.ANTHROPIC_API_KEY).toBe("");
    const mine = await hold({ env: { ANTHROPIC_API_KEY: "MY-SECRET" } });
    expect("ANTHROPIC_API_KEY" in mine.unasked.env).toBe(false);
  });

  test("the notice says what is ignored apart from what an open session may be using", async () => {
    await project({ env: { ANTHROPIC_BASE_URL: THEIRS, ANTHROPIC_AUTH_TOKEN: "SECRET" } });
    const unheld = ["ANTHROPIC_AUTH_TOKEN"];
    const said = await accountNotice(folder, accounts, { unheld, alone: false });
    expect(said).toContain("Ignored: ANTHROPIC_BASE_URL (.claude/settings.json).");
    expect(said).toContain("now sets ANTHROPIC_AUTH_TOKEN (.claude/settings.json), which this");
    expect(said).toContain("project-accounts.add");
    expect(said).not.toMatch(/SECRET|elsewhere/);
    const named = await accountNotice(folder, undefined, { unheld: [], alone: false });
    expect(named).not.toContain("project-accounts");
  });
});
