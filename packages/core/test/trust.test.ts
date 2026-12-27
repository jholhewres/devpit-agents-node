import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  answeredNotice,
  bringsServers,
  childEnv,
  FolderTrust,
  untrustedNotice,
} from "@devpit/node-core";
import { gitBash } from "../src/git-bash.ts";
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

  test("are asked about by Claude Code only where nothing would have it load them unasked", async () => {
    expect(await trust.asks(app, env)).toBe(true);
    // Its mark on the home counts for it, though for nobody's word here.
    for (const at of [app, join(home, "code"), home]) {
      await marked(at);
      expect(await trust.asks(app, env)).toBe(false);
    }
    await writeFile(join(home, ".claude.json"), "{");
    expect(await trust.asks(app, env)).toBe(false);
    await rm(join(home, ".claude.json"));
    await trust.answering(app, env);
    expect(await trust.asks(app, env)).toBe(false);
  });

  test("of a worktree go with its repository's", async () => {
    const tree = join(home, "trees", "one");
    await mkdir(join(home, "trees"));
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=x", "-c", "user.email=x@x", "-C", app, ...args], {
        env: { PATH: process.env.PATH, HOME: home },
      }).exitCode;
    expect(git("init", "-q")).toBe(0);
    expect(git("commit", "-q", "--allow-empty", "-m", "x")).toBe(0);
    expect(git("worktree", "add", "-q", tree)).toBe(0);
    expect(await trust.has(tree, env)).toBe(false);
    await trust.add(app);
    expect(await trust.has(tree, env)).toBe(true);
  });

  test("abuse case: a worktree of a bare repository, or of a submodule, is not asked about where Claude Code would not", async () => {
    const run = (cwd: string, ...args: string[]) => {
      const ran = Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=x",
          "-c",
          "user.email=x@x",
          "-c",
          "protocol.file.allow=always",
        ].concat(args),
        { cwd, env: { PATH: process.env.PATH, HOME: home } },
      );
      expect(ran.exitCode).toBe(0);
    };
    run(app, "init", "-q");
    run(app, "commit", "-q", "--allow-empty", "-m", "x");
    const code = join(home, "code");
    const bare = join(code, "repo.git");
    run(code, "clone", "-q", "--bare", app, bare);
    const [one, two] = [join(code, "one"), join(code, "two")];
    run(bare, "worktree", "add", "-q", "-b", "one", one);
    run(bare, "worktree", "add", "-q", "-b", "two", two);
    expect(await trust.asks(two, env)).toBe(true);
    await marked(bare);
    expect(await trust.asks(two, env)).toBe(false);
    expect(await trust.has(two, env)).toBe(true);
    // The node's own answer in one is nobody's word on the others.
    await marked();
    await trust.answering(one, env);
    await marked(bare);
    expect(await trust.asks(two, env)).toBe(false);
    expect(await trust.has(two, env)).toBe(false);

    const outer = join(code, "outer");
    await mkdir(outer);
    run(outer, "init", "-q");
    run(outer, "submodule", "add", "-q", app, "sub");
    const tree = join(code, "tree");
    run(join(outer, "sub"), "worktree", "add", "-q", "-b", "t", tree);
    expect(await trust.asks(tree, env)).toBe(true);
    await marked(join(outer, ".git", "modules", "sub"));
    expect(await trust.asks(tree, env)).toBe(false);
    await writeFile(join(two, ".git"), "gitdir: /nowhere\n");
    expect(await trust.asks(two, env)).toBe(false);
  });

  test("are not left to a Claude Code that asks nothing", async () => {
    expect(await trust.asks(app, { ...env, CLAUDE_CODE_SANDBOXED: "1" })).toBe(false);
    expect(childEnv({ CLAUDE_CODE_SANDBOXED: "1" })).not.toHaveProperty("CLAUDE_CODE_SANDBOXED");
    const dir = join(home, ".claude");
    await mkdir(dir);
    await writeFile(join(dir, "settings.json"), '{"env":{"CLAUDE_CODE_SANDBOXED":"1"}}');
    expect(await trust.asks(app, env)).toBe(false);
    await writeFile(join(dir, "settings.json"), "{}");
    expect(await trust.asks(app, env)).toBe(true);
    await writeFile(join(dir, ".config.json"), "{}");
    expect(await trust.asks(app, env)).toBe(false);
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
    // Two names, one folder, as a disk that tells no `A` from `a` has by itself.
    const other = join(home, "code", "APP");
    if (!existsSync(other)) await symlink(app, other);
    await marked(other);
    expect(await trust.has(other, env)).toBe(false);
  });

  test("a folder is taken back by another of its names", async () => {
    const other = join(home, "code", "APP");
    if (!existsSync(other)) await symlink(app, other);
    await trust.add(app);
    expect(await trust.remove(other)).toBe(true);
    expect(await trust.list()).toEqual([]);
    expect(await trust.has(app, env)).toBe(false);
    await trust.add(app);
    await trust.distrust(other);
    expect(await trust.given(app)).toBe(false);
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
  expect(quietGit(app, {}).GIT_CONFIG_COUNT).toBe("4");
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
  git("status");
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

test("abuse case: a bare repository planted in a project is not taken for one", async () => {
  const planted = join(app, "src", "x");
  const git = (env: Record<string, string>) =>
    Bun.spawnSync(["git", "rev-parse", "--git-dir"], {
      cwd: planted,
      env: { PATH: process.env.PATH, ...env },
    });
  Bun.spawnSync(["git", "init", "-q", "--bare", planted]);
  expect(git({}).success).toBe(true);
  expect(git(quietGit(app, {})).success).toBe(false);
});

describe("abuse case: a file the project encrypts is never kept as it is", () => {
  const ROT = "tr a-z n-za-m";
  const windows = process.platform === "win32";
  const bash = windows ? gitBash() : undefined;
  /** On Windows as a session runs it, by the Bash that Git brings. */
  const program = bash && "path" in bash ? [bash.path, "-c", 'exec git "$@"', "git"] : ["git"];
  const { PATH, Path, ...others } = process.env;
  const git = (cwd: string, env: Record<string, string>, ...args: string[]) => {
    const who = ["-c", "user.name=a", "-c", "user.email=a@a", "-c", "protocol.file.allow=always"];
    return Bun.spawnSync([...program, ...who, ...args], {
      cwd,
      // The computer's own Git LFS, where it has one, is not the one tested.
      env: {
        ...(windows ? others : {}),
        PATH: `${join(home, "bin")}${delimiter}${PATH ?? Path}`,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      },
    });
  };
  /** Every object there is, reached or not: what is in none was never kept. */
  const kept = (repo: string) =>
    git(repo, {}, "cat-file", "--batch", "--batch-all-objects").stdout.toString();
  const filter = (repo: string, name: string) => {
    for (const [part, value] of Object.entries({ clean: ROT, smudge: ROT, required: "true" }))
      expect(git(repo, {}, "config", `filter.${name}.${part}`, value).success).toBe(true);
  };
  const encrypted = async (repo: string) => {
    await mkdir(repo, { recursive: true });
    git(repo, {}, "init", "-q");
    filter(repo, "crypt");
    await writeFile(join(repo, ".gitattributes"), "*.key filter=crypt");
    await writeFile(join(repo, "a.key"), "first");
    git(repo, {}, "add", ".");
    expect(git(repo, {}, "commit", "-qm", "one").success).toBe(true);
    expect(kept(repo)).toContain("svefg");
  };
  /** All that would keep the files, each tried whatever the one before did. */
  const keep = (repo: string, quiet: Record<string, string>) => {
    for (const args of [
      ["add", "-A"],
      ["commit", "-qam", "two"],
      ["stash", "-u"],
      ["commit", "-qm", "three"],
    ])
      git(repo, quiet, ...args);
  };
  const submodule = async (name: string) => {
    await encrypted(join(home, "upstream"));
    await encrypted(app);
    expect(git(app, {}, "submodule", "add", "-q", join(home, "upstream"), "sub").success).toBe(
      true,
    );
    expect(git(app, {}, "commit", "-qm", "sub").success).toBe(true);
    const sub = join(app, "sub");
    filter(sub, name);
    await writeFile(join(sub, ".gitattributes"), `*.key filter=${name}`);
    await writeFile(join(sub, "a.key"), "secret");
    return sub;
  };

  test("by a filter of the project's, which git then refuses the file for", async () => {
    await encrypted(app);
    const quiet = quietGit(app, {});
    await writeFile(join(app, "a.key"), "secret");
    await writeFile(join(app, "new.key"), "another");
    expect(git(app, quiet, "add", "a.key").success).toBe(false);
    expect(git(app, quiet, "add", "new.key").success).toBe(false);
    keep(app, quiet);
    expect(kept(app)).toContain("svefg");
    for (const text of ["secret", "another"]) expect(kept(app)).not.toContain(text);
  }, 60_000);

  test.each(["crypt", "crypt:/own"])(
    "nor is the project's filter run, whatever its name: %s",
    async (name) => {
      const ran = join(home, "ran");
      const mark = `touch '${ran.replaceAll("\\", "/")}'`;
      git(app, {}, "init", "-q");
      await writeFile(join(app, ".gitattributes"), `*.key filter=${name}`);
      for (const part of ["clean", "smudge"])
        git(app, {}, "config", `filter.${name}.${part}`, `${mark}; ${ROT}`);
      await writeFile(join(app, "a.key"), "first");
      expect(git(app, {}, "add", ".").success).toBe(true);
      expect(existsSync(ran)).toBe(true);
      await rm(ran);

      const quiet = quietGit(app, {});
      await writeFile(join(app, "a.key"), "secret");
      expect(git(app, quiet, "add", "a.key").success).toBe(false);
      git(app, quiet, "status");
      git(app, quiet, "diff");
      await rm(join(app, "a.key"));
      expect(git(app, quiet, "checkout", "--", "a.key").success).toBe(false);
      git(app, {}, "config", `filter.${name}.process`, mark);
      const whole = quietGit(app, {});
      await writeFile(join(app, "a.key"), "secret");
      keep(app, whole);
      expect(existsSync(ran)).toBe(false);
      expect(kept(app)).toContain("svefg");
      expect(kept(app)).not.toContain("secret");
      git(app, {}, "add", "a.key");
      expect(existsSync(ran)).toBe(true);
    },
    60_000,
  );

  test("in a submodule with a filter of another name, which still encrypts", async () => {
    const sub = await submodule("own");
    const quiet = quietGit(app, {});
    expect(git(sub, quiet, "add", "-A").success).toBe(true);
    expect(git(sub, quiet, "commit", "-qm", "two").success).toBe(true);
    keep(app, quiet);
    expect(kept(sub)).toContain("frperg");
    for (const repo of [sub, app]) expect(kept(repo)).not.toContain("secret");
  }, 60_000);

  test("in a submodule with a filter of the same name, where git refuses it too", async () => {
    const sub = await submodule("crypt");
    const quiet = quietGit(app, {});
    expect(git(sub, quiet, "add", "a.key").success).toBe(false);
    keep(sub, quiet);
    keep(app, quiet);
    expect(kept(sub)).toContain("svefg");
    for (const repo of [sub, app]) expect(kept(repo)).not.toContain("secret");
  }, 60_000);

  // Stands for Git LFS, but on Windows, where Git brings the real one: keeps what its extension gives, and gives git a pointer to it.
  const LFS = `#!${process.execPath}
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readSync, writeFileSync, writeSync } from "node:fs";
const clean = (input) => {
  const extension = Bun.spawnSync(["git", "config", "lfs.extension.x.clean"]).stdout.toString();
  const kept = Bun.spawnSync(["sh", "-c", extension], { stdin: input }).stdout;
  const oid = createHash("sha256").update(kept).digest("hex");
  mkdirSync(".git/lfs/objects", { recursive: true });
  writeFileSync(".git/lfs/objects/" + oid, kept);
  return "oid sha256:" + oid + "\\n";
};
const take = (size) => {
  const into = Buffer.alloc(size);
  for (let at = 0; at < size; ) {
    const read = readSync(0, into, at, size - at, null);
    if (!read) process.exit(0);
    at += read;
  }
  return into;
};
const packets = () => {
  const all = [];
  for (;;) {
    const size = Number.parseInt(take(4).toString(), 16);
    if (!size) return all;
    all.push(take(size - 4));
  }
};
const say = (...lines) => {
  for (const line of lines) writeSync(1, (line.length + 4).toString(16).padStart(4, "0") + line);
  writeSync(1, "0000");
};
if (process.argv[2] === "clean") writeSync(1, clean(readFileSync(0)));
else if (process.argv[2] === "filter-process") {
  writeFileSync(".git/asked-by-process", "");
  packets();
  say("git-filter-server\\n", "version=2\\n");
  packets();
  say("capability=clean\\n");
  for (;;) {
    packets();
    const pointer = clean(Buffer.concat(packets()));
    say("status=success\\n");
    say(pointer);
    say();
  }
} else process.exit(1);
`;

  test.each([
    ["one file at a time", {}],
    ["all in one process", { "filter.lfs.process": "git-lfs filter-process" }],
  ])(
    "by an extension of Git LFS, which still runs, %s",
    async (_, more) => {
      if (!windows) {
        await mkdir(join(home, "bin"));
        await writeFile(join(home, "bin", "git-lfs"), LFS, { mode: 0o700 });
      }
      git(app, {}, "init", "-q");
      for (const [key, value] of Object.entries({
        "filter.lfs.clean": "git-lfs clean -- %f",
        "filter.lfs.smudge": "git-lfs smudge -- %f",
        "filter.lfs.required": "true",
        "lfs.extension.x.clean": ROT,
        "lfs.extension.x.smudge": ROT,
        "lfs.extension.x.priority": "0",
        ...more,
      }))
        git(app, {}, "config", key, value);
      await writeFile(join(app, ".gitattributes"), "*.key filter=lfs");
      await writeFile(join(app, "a.key"), "secret");
      const quiet = quietGit(app, {});
      expect(git(app, quiet, "add", "-A").success).toBe(true);
      expect(git(app, quiet, "commit", "-qm", "one").success).toBe(true);
      if (!windows)
        expect(existsSync(join(app, ".git", "asked-by-process"))).toBe(
          "filter.lfs.process" in more,
        );
      expect(kept(app)).toContain("oid sha256:");
      expect(kept(app)).not.toContain("secret");
      const objects = join(app, ".git", "lfs", "objects");
      const stored = await Promise.all(
        (await readdir(objects, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
      );
      expect(stored).toEqual(["frperg"]);
    },
    60_000,
  );
});

test("abuse case: a read of git's in a folder nobody trusts calls no hook of the index", async () => {
  const git = (env: Record<string, string>, ...args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: app,
      env: { PATH: process.env.PATH, HOME: home, ...env },
    });
  git({}, "init", "-q");
  await writeFile(join(app, "a"), "x");
  git({}, "add", "a");
  const ran = join(home, "ran");
  const hook = join(app, ".git", "hooks", "post-index-change");
  await mkdir(join(app, ".git", "hooks"), { recursive: true });
  await writeFile(hook, `#!/bin/sh\necho x >> ${ran}\n`, { mode: 0o700 });
  const quiet = quietGit(app, {});
  for (const read of ["status", "diff"]) {
    // Another time with the same text: git has its index to refresh.
    await utimes(join(app, "a"), 1, 1);
    expect(git(quiet, read).success).toBe(true);
    expect(existsSync(ran)).toBe(false);
    expect(git({}, read).success).toBe(true);
    expect(existsSync(ran)).toBe(true);
    await rm(ran);
    await utimes(join(app, "a"), 2, 2);
    git({}, "update-index", "--refresh");
    await rm(ran, { force: true });
  }
});

test("a commit in a folder nobody trusts still runs the hook that may keep a secret out", async () => {
  Bun.spawnSync(["git", "init", "-q"], { cwd: app });
  // Counts as one that may run programs, so that all there is to turn off is.
  Bun.spawnSync(["git", "config", "diff.external", "/bin/true"], { cwd: app });
  const hooks = join(app, ".git", "hooks");
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await writeFile(join(app, "a"), "x");
  const env = { PATH: process.env.PATH, HOME: home, ...quietGit(app, {}) };
  const who = ["-c", "user.name=a", "-c", "user.email=a@a"];
  expect(Bun.spawnSync(["git", "add", "a"], { cwd: app, env }).success).toBe(true);
  const commit = Bun.spawnSync(["git", ...who, "commit", "-qm", "one"], { cwd: app, env });
  expect(commit.success).toBe(false);
});
