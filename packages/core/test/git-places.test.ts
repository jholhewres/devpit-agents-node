import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AllowList, closed } from "../src/allowlist.ts";
import { canonical } from "../src/canonical.ts";
import { repositoryRoots } from "../src/claude/project-account.ts";
import { FolderTrust } from "../src/claude/trust.ts";
import { leadsAway, leadsAwayInside } from "../src/git-places.ts";
import type { DevpitNode } from "../src/node.ts";
import { Repositories } from "../src/repo.ts";
import { mayRunPrograms, ownFilters, quietGit } from "../src/sessions/git-programs.ts";
import { quietIn, Sessions } from "../src/sessions/sessions.ts";
import { repositoryProblem } from "../src/specialists/project.ts";

const windows = process.platform === "win32";
/** A place nobody answers for. */
const FAR = "//devpit.invalid/share";

let root: string;
let app: string;
let main: string;
const git = (cwd: string, ...args: string[]) => {
  const ran = Bun.spawnSync(
    [
      "git",
      ...["-c", "user.name=a", "-c", "user.email=a@b.c", "-c", "protocol.file.allow=always"],
      ...args,
    ],
    { cwd, stderr: "pipe" },
  );
  if (!ran.success) throw new Error(ran.stderr.toString());
  return ran.stdout.toString();
};
const put = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  root = canonical(mkdtempSync(join(windows ? homedir() : tmpdir(), "dpn-places-")));
  [app, main] = [`${root}/app`, `${root}/main`];
  for (const dir of [app, main]) {
    mkdirSync(dir);
    git(dir, "init", "-q");
    git(dir, "commit", "-q", "--allow-empty", "-m", "x");
  }
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a repository that is all here", () => {
  test("opens: a plain one, in a folder of it, and a folder in none", () => {
    git(app, "remote", "add", "origin", `${FAR}/app.git`);
    git(app, "config", "core.commentChar", ";");
    mkdirSync(join(app, "src"));
    mkdirSync(join(root, "none"));
    for (const at of [app, `${app}/src`, `${root}/none`]) expect(leadsAway(at), at).toBeUndefined();
  });

  test("opens: a worktree, and the one it is of, also when the worktree is gone", () => {
    git(main, "worktree", "add", "-q", `${root}/tree`);
    git(main, "worktree", "add", "-q", `${root}/gone`);
    rmSync(`${root}/gone`, { recursive: true });
    for (const at of [main, `${root}/tree`]) expect(leadsAway(at), at).toBeUndefined();
  });

  test("opens: one with a submodule, and the submodule", async () => {
    git(app, "submodule", "add", "-q", main, "sub");
    for (const at of [app, `${app}/sub`]) expect(leadsAway(at), at).toBeUndefined();
    expect(await leadsAwayInside(app)).toBe("clear");
  });

  test("opens: a worktree whose repository is gone, and what is inside it is still looked at", async () => {
    git(main, "worktree", "add", "-q", `${root}/tree`);
    rmSync(main, { recursive: true });
    const tree = `${root}/tree`;
    expect(leadsAway(tree)).toBeUndefined();
    expect(await leadsAwayInside(tree)).toBe("clear");
    expect(await quietIn(tree, {})).toMatchObject({ GIT_OPTIONAL_LOCKS: "0" });
    put(`${tree}/a/.git`, `gitdir: ${FAR}/.git\n`);
    expect(await leadsAwayInside(tree)).toMatchObject({ away: expect.any(String) });
  });

  test("opens: one with many worktrees", () => {
    for (let i = 0; i < 200; i++)
      put(`${app}/.git/worktrees/w${i}/gitdir`, `${root}/gone${i}/.git\n`);
    expect(leadsAway(app)).toBeUndefined();
  });

  test("opens: one that borrows objects and includes a file, both here", () => {
    put(`${app}/.git/objects/info/alternates`, `${main}/.git/objects\n`);
    put(`${root}/more`, "[user]\n\tname = a\n");
    git(app, "config", "include.path", "../../more");
    expect(leadsAway(app)).toBeUndefined();
  });
});

const ways: Record<string, () => string> = {
  "its `.git`": () => {
    rmSync(`${app}/.git`, { recursive: true });
    put(`${app}/.git`, `gitdir: ${FAR}/.git/worktrees/w\n`);
    return ".git";
  },
  "its `.git`, with backslashes": () => {
    rmSync(`${app}/.git`, { recursive: true });
    put(`${app}/.git`, "gitdir: \\\\devpit.invalid\\share\\.git\n");
    return ".git";
  },
  "its `.git`, as a device": () => {
    rmSync(`${app}/.git`, { recursive: true });
    put(`${app}/.git`, "gitdir: \\\\?\\UNC\\devpit.invalid\\share\\.git\n");
    return ".git";
  },
  "its `.git`, by Windows' own way": () => {
    rmSync(`${app}/.git`, { recursive: true });
    put(`${app}/.git`, "gitdir: \\??\\UNC\\devpit.invalid\\share\\.git\n");
    return ".git";
  },
  commondir: () => {
    put(`${app}/.git/commondir`, `${FAR}/.git\n`);
    return "commondir";
  },
  "the commondir of the worktree it is": () => {
    git(main, "worktree", "add", "-q", `${root}/tree`);
    put(`${main}/.git/worktrees/tree/commondir`, `${FAR}/.git\n`);
    app = `${root}/tree`;
    return "commondir";
  },
  "a worktree of its own": () => {
    put(`${app}/.git/worktrees/w/gitdir`, `${FAR}/.git\n`);
    return "gitdir";
  },
  "the objects it borrows": () => {
    put(`${app}/.git/objects/info/alternates`, `# one\n${FAR}/objects\n`);
    return "alternates";
  },
  "the objects borrowed by those it borrows": () => {
    put(`${app}/.git/objects/info/alternates`, `${main}/.git/objects\n`);
    put(`${main}/.git/objects/info/alternates`, `${FAR}/objects\n`);
    return "alternates";
  },
  "a file it includes": () => {
    git(app, "config", "include.path", `${FAR}/config`);
    return "config";
  },
  "a file it includes on a condition": () => {
    git(app, "config", "includeIf.gitdir:nowhere.path", `${FAR}/config`);
    return "config";
  },
  "a file included by one it includes": () => {
    put(`${root}/more`, `[include]\n\tpath = ${FAR}/config\n`);
    git(app, "config", "include.path", "../../more");
    return "more";
  },
  "where its files are": () => {
    git(app, "config", "core.worktree", `${FAR}/files`);
    return "config";
  },
  "another setting": () => {
    git(app, "config", "core.hooksPath", `${FAR}/hooks`);
    return "config";
  },
  "a folder in it that looks like a repository": () => {
    mkdirSync(`${app}/bare/objects`, { recursive: true });
    put(`${app}/bare/HEAD`, "ref: refs/heads/main\n");
    put(`${app}/bare/commondir`, `${FAR}/.git\n`);
    app = `${app}/bare`;
    return "commondir";
  },
};

describe("abuse case: a repository that leads off this computer's drives is told by the file that does", () => {
  for (const [name, make] of Object.entries(ways))
    test(name, () => {
      const file = make();
      expect(leadsAway(app)).toEndWith(`${file}`);
    });

  test("from a folder in it too", () => {
    git(app, "config", "include.path", `${FAR}/config`);
    mkdirSync(`${app}/src`);
    expect(leadsAway(`${app}/src`)).toEndWith("config");
  });

  const including = (files: number) => {
    let config = "";
    for (let i = 0; i < files; i++) {
      put(`${root}/more/${i}`, "[user]\n\tname = a\n");
      config += `[include]\n\tpath = ${root}/more/${i}\n`;
    }
    appendFileSync(`${app}/.git/config`, config);
  };

  test("and one that includes more files than any does", () => {
    including(40);
    expect(leadsAway(app)).toBeUndefined();
    including(80);
    expect(leadsAway(app)).toBeDefined();
  }, 30_000);

  test("and one that takes too long to look at, in that time", async () => {
    const at = git(main, "rev-parse", "HEAD").trim();
    git(app, "update-index", "--add", "--cacheinfo", `160000,${at},sub`);
    git(app, "clone", "-q", main, "sub");
    expect(await leadsAwayInside(app)).toBe("clear");
    expect(await leadsAwayInside(app, { submodules: 0 })).toEqual({ away: expect.any(String) });
  }, 30_000);

  test("and by a config git cannot read whole", () => {
    appendFileSync(`${app}/.git/config`, `[include]\n\tpath = ${root}/more\n[broken\n`);
    expect(leadsAway(app)).toEndWith("config");
  });
});

describe("abuse case: so is one kept inside another, which a mere `git status` opens", () => {
  test("in any folder of it", async () => {
    put(`${app}/a/b/.git`, `gitdir: ${FAR}/.git\n`);
    expect(leadsAway(app)).toBeUndefined();
    expect(await leadsAwayInside(app)).toEqual({ away: expect.stringMatching(/b[\\/]\.git$/) });
  });

  test("as a submodule, however many folders there are", async () => {
    const at = git(main, "rev-parse", "HEAD").trim();
    git(app, "update-index", "--add", "--cacheinfo", `160000,${at},sub`);
    put(`${app}/sub/.git`, `gitdir: ${FAR}/.git\n`);
    expect(await leadsAwayInside(app, { folders: 0 })).toEqual({
      away: expect.stringMatching(/sub[\\/]\.git$/),
    });
  });

  test("with too many folders to look in, git is told to look in none it does not keep", async () => {
    mkdirSync(`${app}/a/b`, { recursive: true });
    expect(await leadsAwayInside(app, { folders: 1 })).toBe("unknown");
    expect(Object.values(quietGit(app, {}, true))).toContain("status.showUntrackedFiles");
    expect(Object.values(quietGit(app, {}))).not.toContain("status.showUntrackedFiles");
  });
});

test("abuse case: filters that git does not tell whole open no session", () => {
  git(app, "config", "filter.x.clean", "cat");
  expect(ownFilters(app)).toEqual(["x"]);
  expect(() => ownFilters(app, 40)).toThrow("did not tell all the settings");
  appendFileSync(`${app}/.git/config`, "[broken\n");
  expect(() => quietGit(app, {})).toThrow("did not tell all the settings");
});

test("scoop's folder never opens by itself on Windows", () => {
  const home = `${root}/home`;
  for (const name of ["scoop/apps", "code"]) mkdirSync(`${home}/${name}`, { recursive: true });
  const where = { home, nodeHome: `${root}/node` };
  expect(closed(`${home}/scoop/apps`, { ...where, platform: "win32" })).toBe(true);
  expect(closed(`${home}/code`, { ...where, platform: "win32" })).toBe(false);
});

describe.if(windows)("abuse cases, on Windows: such a place is never looked at", () => {
  const away = () => {
    rmSync(`${app}/.git`, { recursive: true });
    put(`${app}/.git`, `gitdir: ${FAR}/.git/worktrees/w\n`);
  };
  const listOf = async () => {
    mkdirSync(`${root}/node`);
    const list = new AllowList(`${root}/node/allowlist.json`, `${root}/node`, `${root}/nobody`);
    await list.add(app);
    await list.add(main);
    return list;
  };

  test("nor taken for the project's main checkout, nor written down", async () => {
    away();
    expect(await repositoryRoots(app)).toEqual({ root: app, main: app });
    const file = `${root}/trust.json`;
    expect(await new FolderTrust(file, root).answering(app, { CLAUDE_CONFIG_DIR: root })).toBe(app);
    expect(await Bun.file(file).text()).not.toContain("devpit.invalid");
  });

  test("nor when it was written down before", async () => {
    const drive = `//localhost/${app[0]}$${app.slice(2)}`;
    const file = `${root}/trust.json`;
    await Bun.write(file, JSON.stringify({ answered: [drive], trusted: [] }));
    await Bun.write(
      `${root}/.claude.json`,
      JSON.stringify({ projects: { [app]: { hasTrustDialogAccepted: true } } }),
    );
    // Looked at, it is this same folder, and the mark would not count.
    expect(await new FolderTrust(file, `${root}/home`).has(app, { CLAUDE_CONFIG_DIR: root })).toBe(
      true,
    );
  });

  test("no session opens there, and the operator is told why", async () => {
    const sessions = Object.create(Sessions.prototype);
    sessions.options = {
      node: { allowList: await listOf(), detection: { tmux: { installed: true } } },
      claudeBin: () => "C:\\claude.exe",
      env: process.env,
    };
    const admits = (folder: string) =>
      sessions.admissible({ folder, cli: "claude", purpose: "task", brief: "x" });
    expect(admits(app)).toMatchObject({ folder: app });
    away();
    expect(admits(app)).toMatchObject({
      code: "folder_not_allowed",
      reason: expect.stringContaining("not on a drive of this computer"),
    });
    expect(admits(main)).toMatchObject({ folder: main });
  });

  test("no git runs there", async () => {
    git(app, "config", "include.path", `${FAR}/config`);
    expect(mayRunPrograms(app)).toBe(true);
    expect(mayRunPrograms(main)).toBe(false);
    expect(await repositoryProblem(app)).toMatchObject({ code: "repository" });
    expect(await repositoryProblem(main)).toBeUndefined();
    let ran = 0;
    const repositories = new Repositories({
      node: { on: () => {}, allowList: await listOf() } as unknown as DevpitNode,
      exec: async () => {
        ran++;
        throw new Error("none is to run");
      },
    });
    expect(await repositories.read(app)).toEqual({ git: false });
    expect(ran).toBe(0);
  });

  test("nor does one open with such a place inside, in a folder nobody trusts", async () => {
    expect(await quietIn(app, {})).toMatchObject({ GIT_OPTIONAL_LOCKS: "0" });
    put(`${app}/a/.git`, `gitdir: ${FAR}/.git\n`);
    expect(quietIn(app, {})).rejects.toMatchObject({ code: "folder_not_allowed" });
  });

  test("the changes of one with such a place inside are not counted", async () => {
    const node = { on: () => {}, allowList: await listOf() } as unknown as DevpitNode;
    const repositories = new Repositories({ node });
    expect(await repositories.read(app)).toMatchObject({ git: true, dirty: 0 });
    put(`${app}/a/.git`, `gitdir: ${FAR}/.git\n`);
    const read = await repositories.read(app);
    expect(read).toMatchObject({ git: true });
    expect(read).not.toHaveProperty("dirty");
  });
});
