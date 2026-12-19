import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bringsServers, FolderTrust } from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let home: string;
let app: string;
let env: Record<string, string>;
let trust: FolderTrust;
const kept = () => join(home, ".devpit-node", "trusted-folders.json");
/** What Claude Code's own file says, as it writes it. */
const marked = (...folders: string[]) =>
  writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      oauthAccount: { emailAddress: "private@example.com" },
      projects: Object.fromEntries(folders.map((f) => [f, { hasTrustDialogAccepted: true }])),
    }),
  );

beforeEach(async () => {
  tmp = await tempHome("devpit-trust-");
  home = await realpath(tmp.home);
  app = join(home, "code", "app");
  env = { HOME: home };
  await mkdir(join(app, "src"), { recursive: true });
  await mkdir(join(home, ".devpit-node"), { mode: 0o700 });
  trust = new FolderTrust(kept(), home);
});
afterEach(() => tmp.cleanup());

describe("a folder's own settings and hooks", () => {
  test("run where the person trusted it in Claude Code, or a folder above", async () => {
    expect(await trust.has(app, env)).toBe(false);
    await marked(join(home, "code"));
    expect(await trust.has(app, env)).toBe(true);
    expect(await trust.has(join(home, "other"), env)).toBe(false);
  });

  test("a profile in a folder of its own has its own marks", async () => {
    await marked(app);
    const CLAUDE_CONFIG_DIR = join(home, "work-profile");
    await mkdir(CLAUDE_CONFIG_DIR);
    expect(await trust.has(app, { ...env, CLAUDE_CONFIG_DIR })).toBe(false);
  });

  test("abuse case: the home marked as trusted, or what holds it, opens no project", async () => {
    await marked(home, join(home, ".."), "/");
    expect(await trust.has(app, env)).toBe(false);
    expect(await trust.has(home, env)).toBe(false);
  });

  test("abuse case: a repository takes no trust from the folders it was cloned into", async () => {
    await mkdir(join(app, ".git"));
    await marked(join(home, "code"));
    expect(await trust.has(app, env)).toBe(false);
    expect(await trust.has(join(app, "src"), env)).toBe(false);
    await marked(app);
    expect(await trust.has(join(app, "src"), env)).toBe(true);
  });

  test("abuse case: what cannot be read, or is not as expected, trusts nothing", async () => {
    const file = join(home, ".claude.json");
    for (const text of [
      "{",
      "null",
      "[]",
      '{"projects":[]}',
      JSON.stringify({ projects: { [app]: null } }),
      JSON.stringify({ projects: { [app]: { hasTrustDialogAccepted: "true" } } }),
    ]) {
      await writeFile(file, text);
      expect(await trust.has(app, env)).toBe(false);
    }
    await rm(file);
    await mkdir(file);
    expect(await trust.has(app, env)).toBe(false);
  });
});

describe("where the node answered Claude Code's question", () => {
  test("abuse case: the mark it leaves never counts, in the folder nor in it", async () => {
    await trust.answering(app, env);
    await marked(app, join(app, "src"));
    expect(await trust.has(app, env)).toBe(false);
    expect(await trust.has(join(app, "src"), env)).toBe(false);
  });

  test("abuse case: nor the one on its repository, unless a person had left it", async () => {
    await mkdir(join(app, ".git"));
    await trust.answering(join(app, "src"), env);
    await marked(app);
    expect(await trust.has(app, env)).toBe(false);

    const api = join(home, "code", "api");
    await mkdir(join(api, ".git"), { recursive: true });
    await marked(api);
    await trust.answering(join(api, "src"), env);
    expect(await trust.has(api, env)).toBe(true);
    expect(await trust.has(join(api, "src"), env)).toBe(false);
  });

  test("counts once the person says so here, and no more once they take it back", async () => {
    await trust.answering(app, env);
    await marked(app);
    await trust.add(app);
    expect(await trust.list()).toEqual([app]);
    expect(await trust.given(join(app, "src"))).toBe(true);
    expect(await trust.has(app, env)).toBe(true);
    expect(await trust.remove(app)).toBe(true);
    expect(await trust.remove(app)).toBe(false);
    expect(await trust.has(app, env)).toBe(false);
  });

  test("abuse case: a file of its own it cannot read trusts nothing, and cannot be written over", async () => {
    await marked(app);
    await writeFile(kept(), "{", { mode: 0o600 });
    expect(await trust.has(app, env)).toBe(false);
    await expect(trust.answering(app, env)).rejects.toThrow();
    expect(await readFile(kept(), "utf8")).toBe("{");
  });

  test("keeps folders alone, nothing else of Claude Code's file", async () => {
    await marked(join(home, "other"));
    await trust.answering(app, env);
    expect(JSON.parse(await readFile(kept(), "utf8"))).toEqual({ answered: [app], trusted: [] });
  });
});

test("a project's MCP servers are seen from any folder of it", async () => {
  expect(bringsServers(join(app, "src"))).toBe(false);
  await writeFile(join(app, ".mcp.json"), "{}");
  expect(bringsServers(join(app, "src"))).toBe(true);
});
