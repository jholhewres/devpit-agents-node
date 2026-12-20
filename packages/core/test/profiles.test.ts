import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeProfiles, changeConfig, loginFor, underConfigDir } from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let path: string;
let loggedIn: Record<string, boolean | undefined>;
let asked: string[];
let now: number;
let profiles: ClaudeProfiles;

const dir = (name: string) => join(home.home, name);

beforeEach(async () => {
  home = await tempHome();
  path = dir("config.json");
  loggedIn = {};
  asked = [];
  now = 0;
  for (const name of ["work", "own"]) await mkdir(dir(name), { mode: 0o700 });
  await changeConfig(path, { claudeProfiles: { work: dir("work"), own: dir("own") } });
  profiles = new ClaudeProfiles({
    path,
    bin: () => "/bin/claude",
    env: { HOME: home.home, KEEP: "1" },
    now: () => now,
    exec: async (cmd, options) => {
      const of = options?.env?.CLAUDE_CONFIG_DIR ?? "default";
      asked.push(`${cmd.slice(1).join(" ")} ${of}`);
      const is = loggedIn[of] ?? true;
      return {
        code: 0,
        stdout: JSON.stringify({ loggedIn: is, email: "someone@example.com" }),
        stderr: "",
        timedOut: false,
      };
    },
  });
});
afterEach(() => home.cleanup());

describe("the operator's Claude Code profiles", () => {
  test("the first that is logged in is taken, in the order asked", async () => {
    expect(await profiles.choose(["own", "work"])).toMatchObject({
      profile: "own",
      configDir: dir("own"),
      env: { KEEP: "1", CLAUDE_CONFIG_DIR: dir("own") },
    });
    loggedIn[dir("own")] = false;
    now += 60_000;
    expect((await profiles.choose(["own", "work"])).profile).toBe("work");
    const fallback = await profiles.choose(["gone", "default"]);
    expect(fallback).toMatchObject({ profile: "default", configDir: dir(".claude") });
    expect(fallback.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  test("one in ~/.claude runs unnamed, with ~/.claude.json, never with the node's own folder", async () => {
    await mkdir(dir(".claude"), { mode: 0o700 });
    await changeConfig(path, { claudeProfiles: { hosting: dir(".claude") } });
    const node = new ClaudeProfiles({
      path,
      bin: () => "/bin/claude",
      env: { HOME: home.home, CLAUDE_CONFIG_DIR: dir("own") },
      exec: async () => ({ code: 0, stdout: '{"loggedIn":true}', stderr: "", timedOut: false }),
    });
    const hosting = await node.choose(["hosting"]);
    expect(hosting.configDir).toBe(dir(".claude"));
    expect(hosting.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect((await node.choose(["default"])).env.CLAUDE_CONFIG_DIR).toBe(dir("own"));
    expect(underConfigDir({ HOME: home.home }, `${dir(".claude")}/`)).toEqual({ HOME: home.home });
    expect(underConfigDir({ HOME: home.home }, dir("own"))).toEqual({
      HOME: home.home,
      CLAUDE_CONFIG_DIR: dir("own"),
    });
  });

  test("abuse case: with none of them it is refused, never run with another login", async () => {
    loggedIn[dir("work")] = false;
    const refused = profiles.choose(["gone", "__proto__", "work"]);
    await expect(refused).rejects.toMatchObject({ code: "cli_profile_unavailable" });
    await expect(refused).rejects.toThrow("gone is not on this computer");
    await expect(refused).rejects.toThrow("work is not logged in");
    await expect(refused).rejects.not.toThrow(home.home);
    await expect(loginFor(["work"], {})).rejects.toMatchObject({ code: "cli_profile_unavailable" });
  });

  test("abuse case: a profile another account could change is neither offered nor used", async () => {
    await chmod(dir("work"), 0o777);
    expect((await profiles.list()).map((p) => p.name)).toEqual(["own"]);
    await expect(profiles.choose(["work"])).rejects.toThrow("work cannot be used");
    expect(asked.some((a) => a.includes(dir("work")))).toBe(false);
  });

  test("abuse case: a login in the node's own environment never stands in for a profile's", async () => {
    const own = {
      ANTHROPIC_API_KEY: "x",
      ANTHROPIC_AUTH_TOKEN: "x",
      ANTHROPIC_BASE_URL: "x",
      CLAUDE_CODE_OAUTH_TOKEN: "x",
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: "3",
      CLAUDE_CODE_USE_BEDROCK: "1",
      ANTHROPIC_PROFILE: "x",
      ANTHROPIC_CONFIG_DIR: "/x",
      ANTHROPIC_FEDERATION_RULE_ID: "x",
      ANTHROPIC_ORGANIZATION_ID: "x",
      ANTHROPIC_IDENTITY_TOKEN_FILE: "/x",
      ANTHROPIC_ANOTHER_TO_COME: "x",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/x",
      CLAUDE_CODE_HOST_CREDS_FILE: "/x",
      CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1",
      CLAUDE_CODE_SESSION_ACCESS_TOKEN: "x",
    };
    const kept = {
      HOME: home.home,
      ANTHROPIC_MODEL: "m",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "m",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "1000",
    };
    const seen: object[] = [];
    const node = new ClaudeProfiles({
      path,
      bin: () => "/bin/claude",
      env: { ...kept, ...own },
      exec: async (_cmd, options) => {
        seen.push({ ...options?.env });
        return { code: 0, stdout: '{"loggedIn":true}', stderr: "", timedOut: false };
      },
    });
    // Without a folder of its own there, the CLI takes the account active in ~/.config/anthropic.
    const clean = {
      ...kept,
      CLAUDE_CONFIG_DIR: dir("work"),
      ANTHROPIC_CONFIG_DIR: join(dir("work"), "anthropic"),
    };
    expect((await node.choose(["work"])).env).toEqual(clean);
    expect(seen).toEqual([clean]);
    // The node's default is that login.
    expect((await node.choose(["default"])).env).toMatchObject(own);
  });

  test("abuse case: the node's own login never answers for a profile in the same folder", async () => {
    const key = { HOME: home.home, CLAUDE_CONFIG_DIR: dir("work"), ANTHROPIC_API_KEY: "x" };
    const node = new ClaudeProfiles({
      path,
      bin: () => "/bin/claude",
      env: key,
      exec: async (_cmd, options) => ({
        code: 0,
        stdout: JSON.stringify({ loggedIn: !!options?.env?.ANTHROPIC_API_KEY }),
        stderr: "",
        timedOut: false,
      }),
    });
    expect((await node.choose(["default"])).profile).toBe("default");
    await expect(node.choose(["work"])).rejects.toThrow("work is not logged in");
  });

  test("no more are told than a message carries", async () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`p${i}`, dir("work")]));
    await changeConfig(path, { claudeProfiles: many });
    expect(await profiles.list()).toHaveLength(16);
  });

  test("only names and logins are told, and the CLI is asked once a minute", async () => {
    loggedIn[dir("own")] = false;
    expect(await profiles.list()).toEqual([
      { cli: "claude", name: "work", loggedIn: true },
      { cli: "claude", name: "own", loggedIn: false },
    ]);
    await profiles.list();
    expect(asked).toHaveLength(2);
    expect(asked[0]).toStartWith("auth status --json");
    now += 60_000;
    await profiles.list();
    expect(asked).toHaveLength(4);
  });

  test("with none asked for, the node's own login is used as before", async () => {
    const env = { HOME: home.home };
    expect(await loginFor(undefined, { profiles, env })).toEqual({
      configDir: dir(".claude"),
      env,
    });
    expect(asked).toEqual([]);
  });
});
