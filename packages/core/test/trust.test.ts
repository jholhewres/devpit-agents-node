import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { answeredNotice, bringsServers, FolderTrust, untrustedNotice } from "@devpit/node-core";
import { quietGit } from "../src/sessions/git-programs.ts";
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
    // Told to the person, as Claude Code no longer asks in all of it.
    expect(await trust.answering(join(app, "src"), env)).toBe(app);
    await marked(app);
    expect(await trust.has(app, env)).toBe(false);

    const api = join(home, "code", "api");
    await mkdir(join(api, ".git"), { recursive: true });
    await marked(api);
    expect(await trust.answering(join(api, "src"), env)).toBe(join(api, "src"));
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

  test("abuse case: what a person took back does not come back by Claude Code's mark", async () => {
    // Answered by the node while the person trusted it, or had it listed before.
    await trust.add(app);
    await marked(app);
    await trust.remove(app);
    expect(await trust.has(app, env)).toBe(false);
    await marked(join(home, "other", "sub"));
    await trust.distrust(join(home, "other"));
    expect(await trust.has(join(home, "other", "sub"), env)).toBe(false);
  });

  test("a folder trusted here counts for those in it, also where the node answered", async () => {
    await trust.answering(app, env);
    await trust.add(join(home, "code"));
    expect(await trust.has(app, env)).toBe(true);
  });

  test("abuse case: another name of the same folder is the same folder", async () => {
    await trust.answering(app, env);
    // As on a disk that tells no `A` from `a`: two names, one folder.
    const other = join(home, "code", "APP");
    await symlink(app, other);
    await marked(other);
    expect(await trust.has(other, env)).toBe(false);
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

test("abuse case: git in a folder nobody trusts runs no program of the repository's", async () => {
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: app, env: { PATH: process.env.PATH, ...quiet } });
  let quiet: Record<string, string> = {};
  git("init", "-q");
  expect(quietGit(app, {})).toEqual({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: "false",
  });
  await writeFile(join(app, "a.txt"), "one");
  git("add", "a.txt");
  const ran = join(home, "ran");
  const program = join(home, "program");
  await writeFile(program, `#!/bin/sh\necho x >> ${ran}\ncat\n`, { mode: 0o700 });
  await writeFile(join(app, ".gitattributes"), "*.txt filter=x");
  await writeFile(
    join(app, ".git", "hooks", "post-index-change"),
    `#!/bin/sh\necho x >> ${ran}\n`,
    {
      mode: 0o700,
    },
  );
  git("config", "filter.x.clean", program);
  git("config", "core.fsmonitor", program);
  await writeFile(join(app, "a.txt"), "two");
  // As it is with nothing said to git: the programs are there to run.
  expect(git("status").success).toBe(true);
  expect(existsSync(ran)).toBe(true);
  await rm(ran);

  quiet = quietGit(app, { GIT_CONFIG_COUNT: "0" });
  await writeFile(join(app, "a.txt"), "six");
  expect(git("status").success).toBe(true);
  expect(existsSync(ran)).toBe(false);
  expect(quietGit(app, { GIT_CONFIG_COUNT: "2" }).GIT_CONFIG_KEY_2).toBe("core.fsmonitor");
});

test("abuse case: a project that names another's checkout as its own is not believed", async () => {
  const other = join(home, "code", "other");
  await mkdir(join(other, ".git", "worktrees", "w"), { recursive: true });
  await writeFile(join(app, ".git"), `gitdir: ${other}/.git/worktrees/w\n`);
  expect(await trust.answering(app, env)).toBe(app);
  await writeFile(join(other, ".git", "worktrees", "w", "gitdir"), `${join(app, ".git")}\n`);
  expect(await trust.answering(app, env)).toBe(other);
  expect(answeredNotice(app, "/x\u001b[2Jy")).not.toContain("\u001b");
});

test("a home that is a repository is not written down, so what the person trusts in it counts", async () => {
  await mkdir(join(home, ".git"));
  expect(await trust.answering(join(app, "src"), env)).toBe(join(app, "src"));
  await marked(join(home, "code", "other"));
  expect(await trust.has(join(home, "code", "other"), env)).toBe(true);
});

test("a session says what was left out, the person's own servers too", () => {
  const said = (tell: boolean, noServers: boolean) => untrustedNotice("/a b", { tell, noServers });
  expect(said(true, false)).toContain("CLAUDE.md may not be. To trust it");
  expect(said(true, true)).toContain("; nor were your own MCP servers, as");
  expect(said(false, true)).toContain("so your own MCP servers were not loaded, as");
  expect(said(true, true)).toContain("trusted-folders.add '/a b'");
});
