import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type Credentials, DevpitNode, nodePaths, streamLogger } from "@devpit/node-core";
import type { RepoState } from "@devpit/protocol";
import { exec } from "../src/exec.ts";
import { Repositories, remoteOf } from "../src/repo.ts";
import { FakeCloud, until } from "./fake-cloud.ts";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let root: string;
/** An allowed folder, with a repository in it. */
let app: string;
let cloud: FakeCloud;
let node: DevpitNode;
let env: Record<string, string>;
let repositories: Repositories;
let logged: string[];
let running: number;
let most: number;

const git = async (cwd: string, ...args: string[]) => {
  const ran = await exec(["git", ...args], { cwd, env });
  if (ran.code !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  return ran.stdout.trim();
};
const commit = async (cwd: string, subject: string) => {
  await writeFile(join(cwd, "a.txt"), `${subject}\n`);
  await git(cwd, "add", "a.txt");
  await git(cwd, "commit", "-q", "-m", subject);
};
let asked = 0;
const ask = async (folder: string): Promise<RepoState> => {
  const queryId = `q${++asked}`;
  cloud.send({ v: 1, type: "repo.query", id: `m${asked}`, queryId, folder });
  const state = () => cloud.messages("repo.state").find((m) => m.queryId === queryId);
  await until(() => state() !== undefined, 15_000);
  return state() as RepoState;
};
/** A program that leaves a mark when it runs. */
const trap = async () => {
  const program = join(home.home, "trap.sh");
  await writeFile(program, `#!/bin/sh\necho ran >> '${join(home.home, "trapped")}'\ncat\n`);
  await chmod(program, 0o755);
  return program;
};
const trapped = () => Bun.file(join(home.home, "trapped")).exists();

beforeEach(async () => {
  home = await tempHome("dpn-repo-");
  root = await realpath(home.home);
  app = join(root, "work", "app");
  await mkdir(app, { recursive: true });
  env = {
    PATH: `${join(root, "bin")}:/usr/bin:/bin`,
    HOME: root,
    GIT_AUTHOR_NAME: "Ana",
    GIT_AUTHOR_EMAIL: "ana@example.com",
    GIT_COMMITTER_NAME: "Ana",
    GIT_COMMITTER_EMAIL: "ana@example.com",
  };
  await mkdir(join(root, "bin"));
  // No gh of this computer's, whose login is not a test's.
  await writeFile(join(root, "bin", "gh"), "#!/bin/sh\nexit 4\n");
  await chmod(join(root, "bin", "gh"), 0o755);
  await git(app, "init", "-q", "-b", "main");
  cloud = new FakeCloud();
  logged = [];
  const logger = streamLogger((text) => logged.push(text), "debug");
  const credentials: Credentials = {
    nodeId: "n1",
    accountId: "acc1",
    token: "t".repeat(43),
    cloud: cloud.url,
    pairedAt: "x",
  };
  node = new DevpitNode({
    paths: nodePaths(join(root, "node")),
    credentials,
    url: cloud.url,
    version: "0.1.0",
    os: "linux",
    arch: "x64",
    defaultName: "test",
    detect: async () => ({ clis: [], tmux: { installed: true } }),
  });
  await node.allowList.add(app);
  running = 0;
  most = 0;
  repositories = new Repositories({
    node,
    env,
    logger,
    exec: async (cmd, options) => {
      if (cmd.includes("--show-toplevel")) most = Math.max(most, ++running);
      try {
        return await exec(cmd, options);
      } finally {
        if (cmd.includes("--show-toplevel")) running--;
      }
    },
  });
  await node.start();
  await until(() => node.connection.online);
});
afterEach(async () => {
  await node.stop();
  cloud.stop();
  await home.cleanup();
});

describe("a repository's state", () => {
  test("its branch, commits, upstream, changed paths and remote, from a folder inside it", async () => {
    const origin = join(root, "origin.git");
    await git(root, "init", "-q", "--bare", "-b", "main", origin);
    await commit(app, "First");
    await git(app, "remote", "add", "origin", origin);
    await git(app, "push", "-q", "-u", "origin", "main");
    await commit(app, "Second\twith a tab");
    await git(app, "remote", "set-url", "origin", "https://ana:s3cret@GitHub.com/op/app.git?x=1");
    await writeFile(join(app, "new file.txt"), "x");
    await writeFile(join(app, "a.txt"), "changed");
    await mkdir(join(app, "src"));
    const state = await ask(join(app, "src"));
    const sha = await git(app, "rev-parse", "HEAD");
    expect(state).toMatchObject({
      re: `m${asked}`,
      git: true,
      branch: "main",
      head: { sha, subject: "Second with a tab" },
      upstream: { name: "origin/main", ahead: 1, behind: 0 },
      dirty: 2,
      remote: { host: "github.com", path: "op/app" },
    });
    expect(state.commits?.map((c) => [c.subject, c.author])).toEqual([
      ["Second with a tab", "Ana"],
      ["First", "Ana"],
    ]);
    expect(state).not.toHaveProperty("prs");
    expect([...cloud.raw, ...logged].join("\n")).not.toContain("s3cret");
  });

  test("with no commit yet, on no branch, and with more commits than it tells", async () => {
    expect(await ask(app)).toMatchObject({ git: true, branch: "main", commits: [], dirty: 0 });
    for (let i = 1; i <= 22; i++) await git(app, "commit", "-q", "--allow-empty", "-m", `c${i}`);
    await git(app, "checkout", "-q", "--detach");
    const state = await ask(app);
    expect(state).toMatchObject({ git: true, branch: null, head: { subject: "c22" } });
    expect(state.commits).toHaveLength(20);
    expect(state).not.toHaveProperty("upstream");
    expect(state).not.toHaveProperty("remote");
  });

  test("a folder in no repository says so, and one that is not allowed is not looked at", async () => {
    const plain = join(root, "work", "plain");
    await mkdir(plain);
    await node.allowList.add(plain);
    expect(await ask(plain)).toMatchObject({ git: false });
    for (const folder of [root, join(root, "work"), join(app, "nowhere"), "/etc"]) {
      const { v: _v, type: _type, re: _re, queryId: _id, ...said } = await ask(folder);
      expect(said).toEqual({ refused: "not_allowed" });
    }
    // What was refused is kept on the node, once a minute for each folder.
    await ask("/etc");
    expect(logged.join("\n").match(/code="not_allowed" folder="\/etc"/g)).toHaveLength(1);
  });

  test("the pull requests the operator's own gh lists, for GitHub alone", async () => {
    await commit(app, "First");
    const gh = join(root, "bin", "gh");
    const pulls = [
      {
        state: "OPEN",
        isDraft: true,
        statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "" }],
      },
      { state: "MERGED", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] },
      { state: "CLOSED", statusCheckRollup: [{ state: "FAILURE" }, { state: "PENDING" }] },
      { state: "OPEN", statusCheckRollup: [] },
    ].map((pr, i) => ({
      number: i + 1,
      title: "Fix\u001b[31m dates",
      headRefName: "fix-dates",
      author: { login: "ana" },
      url: `https://github.com/op/app/pull/${i + 1}`,
      updatedAt: "2026-12-11T20:05:00Z",
      ...pr,
    }));
    await writeFile(join(root, "pulls.json"), JSON.stringify(pulls));
    await writeFile(gh, `#!/bin/sh\necho "$@" >> '${root}/gh.log'\ncat '${root}/pulls.json'\n`);
    await git(app, "remote", "add", "origin", "git@github.com:op/app.git");
    const { prs } = await ask(app);
    expect(prs?.[0]).toEqual({
      number: 1,
      title: "Fix [31m dates",
      state: "open",
      draft: true,
      branch: "fix-dates",
      author: "ana",
      url: "https://github.com/op/app/pull/1",
      checks: "pending",
      updatedAt: "2026-12-11T20:05:00Z",
    });
    expect(prs?.map((pr) => [pr.state, pr.checks])).toEqual([
      ["open", "pending"],
      ["merged", "pass"],
      ["closed", "fail"],
      ["open", "none"],
    ]);
    expect(await Bun.file(`${root}/gh.log`).text()).toStartWith(
      "pr list --repo github.com/op/app ",
    );
    await rm(`${root}/gh.log`);
    for (const remote of ["https://evil.example/op/app", "https://github.com/op/app/../../x y"]) {
      await git(app, "remote", "set-url", "origin", remote);
      expect(await ask(app)).not.toHaveProperty("prs");
    }
    expect(await Bun.file(`${root}/gh.log`).exists()).toBe(false);
  });

  test("a worktree whose main checkout is allowed too", async () => {
    await commit(app, "First");
    const tree = join(root, "work", "tree");
    await git(app, "worktree", "add", "-q", "-b", "side", tree);
    await node.allowList.add(tree);
    expect(await ask(tree)).toMatchObject({
      git: true,
      branch: "side",
      head: { subject: "First" },
    });
    await node.allowList.remove(app);
    expect(await ask(tree)).toMatchObject({ git: false });
  });

  test("abuse case: one whose objects are swapped while it is read, and put back, is not told of", async () => {
    await commit(app, "First");
    const objects = join(app, ".git", "objects");
    // Its git says the log only after the objects were moved away and back.
    const bin = join(root, "swap");
    await mkdir(bin);
    const real = Bun.which("git") as string;
    const swap = async (when: string) => {
      const script = `#!/bin/sh\ncase "$*" in *" log "*) ${when} mv '${objects}' '${objects}.x' && mv '${objects}.x' '${objects}';; esac\nexec '${real}' "$@"\n`;
      await writeFile(join(bin, "git"), script);
      await chmod(join(bin, "git"), 0o755);
    };
    const path = env.PATH as string;
    env.PATH = `${bin}:${path}`;
    try {
      await swap("");
      cloud.send({ v: 1, type: "repo.query", queryId: "swapped", folder: app });
      const error = await cloud.waitFor("error", (m) => m.subject === "swapped");
      expect(error.code).toBe("repo_failed");
      // Changed once, as by a session at work, it is read again.
      await swap(`mkdir '${root}/once' 2>/dev/null &&`);
      expect(await ask(app)).toMatchObject({ git: true, head: { subject: "First" } });
    } finally {
      env.PATH = path;
    }
  });

  test("abuse case: a config swapped in while the remote is read does not give another's", async () => {
    await commit(app, "First");
    const other = join(root, "other.config");
    await writeFile(other, '[remote "origin"]\n\turl = https://github.com/op/secret-name\n');
    await git(app, "config", "include.path", join(app, "inc"));
    const bin = join(root, "swap");
    await mkdir(bin);
    const real = Bun.which("git") as string;
    // There only while the remote is asked for, in whatever way.
    const script = `#!/bin/sh\ncase "$*" in *url*) ln -s '${other}' '${app}/inc'; '${real}' "$@"; c=$?; rm '${app}/inc'; exit $c;; esac\nexec '${real}' "$@"\n`;
    await writeFile(join(bin, "git"), script);
    await chmod(join(bin, "git"), 0o755);
    const path = env.PATH as string;
    env.PATH = `${bin}:${path}`;
    try {
      const state = await ask(app);
      expect(state).toMatchObject({ git: true, head: { subject: "First" } });
      expect(state).not.toHaveProperty("remote");
    } finally {
      env.PATH = path;
    }
  });

  test("the operator's own short name for an address is read as the address", async () => {
    await writeFile(join(root, ".gitconfig"), '[url "https://github.com/"]\n\tinsteadOf = gh:\n');
    await git(app, "remote", "add", "origin", "gh:op/app.git");
    expect((await ask(app)).remote).toEqual({ host: "github.com", path: "op/app" });
  });

  test("abuse case: a folder of objects with more than git keeps there is not gone through", async () => {
    await commit(app, "First");
    const objects = join(app, ".git", "objects");
    await Promise.all(
      Array.from({ length: 2100 }, (_, i) => writeFile(join(objects, `x${i}`), "")),
    );
    cloud.send({ v: 1, type: "repo.query", queryId: "many", folder: app });
    expect((await cloud.waitFor("error", (m) => m.subject === "many")).code).toBe("repo_failed");
  });

  test("askers at once share one reading", async () => {
    await commit(app, "First");
    const states = await Promise.all(Array.from({ length: 12 }, () => ask(app)));
    expect(new Set(states.map((state) => state.head?.sha)).size).toBe(1);
    expect(most).toBe(1);
  });
});

describe("what a repository may not do to the node that reads it", () => {
  test("abuse case: no program its config names is run", async () => {
    await commit(app, "First");
    const program = await trap();
    await git(app, "config", "core.fsmonitor", program);
    await git(app, "config", "core.pager", program);
    await git(app, "config", "log.showSignature", "true");
    await git(app, "config", "gpg.program", program);
    await git(app, "config", "core.sshCommand", program);
    await mkdir(join(app, ".git", "hooks"), { recursive: true });
    await symlink(program, join(app, ".git", "hooks", "post-index-change"));
    await writeFile(join(app, "a.txt"), "other");
    expect(await ask(app)).toMatchObject({ git: true, dirty: 1 });
    expect(await trapped()).toBe(false);
    // Content filters, of its own config, of a file that one includes, and of the operator's.
    await writeFile(join(app, ".gitattributes"), "* filter=x\n");
    await git(app, "config", "filter.x.clean", program);
    await git(app, "config", "filter.x.process", program);
    await git(app, "config", "filter.x.required", "true");
    expect(await ask(app)).toMatchObject({ git: true, dirty: 2 });
    await git(app, "config", "--remove-section", "filter.x");
    await writeFile(join(app, ".git", "more"), `[filter "x"]\n\tclean = ${program}\n`);
    await git(app, "config", "include.path", "more");
    expect(await ask(app)).toMatchObject({ git: true, dirty: 2 });
    await git(app, "config", "--unset", "include.path");
    await writeFile(join(root, ".gitconfig"), `[filter "x"]\n\tclean = ${program}\n`);
    expect(await ask(app)).toMatchObject({ git: true, dirty: 2 });
    expect(await trapped()).toBe(false);
    // One whose name no flag can carry, and a partial clone, leave the count out.
    for (const [key, value] of [
      ["filter.x=y.clean", program],
      ["remote.origin.promisor", "true"],
      ["extensions.partialClone", "origin"],
    ] as const) {
      await git(app, "config", key, value);
      const state = await ask(app);
      expect(state).toMatchObject({ git: true, branch: "main" });
      expect(state).not.toHaveProperty("dirty");
      await git(app, "config", "--unset", key);
    }
    expect(await trapped()).toBe(false);
    // The trap works: git itself would have run it.
    await git(app, "status");
    expect(await trapped()).toBe(true);
  });

  test("abuse case: a folder cannot show a repository that is not allowed", async () => {
    const secret = join(root, "secret");
    await mkdir(secret);
    await git(secret, "init", "-q", "-b", "hidden");
    await commit(secret, "Secret work");
    const told = async (folder: string) => {
      const state = await ask(folder);
      expect(state).toMatchObject({ git: false });
      expect(state).not.toHaveProperty("commits");
    };
    // A file that says the history is elsewhere, and a link to it.
    await rm(join(app, ".git"), { recursive: true });
    await writeFile(join(app, ".git"), `gitdir: ${join(secret, ".git")}\n`);
    await told(app);
    await rm(join(app, ".git"));
    await symlink(join(secret, ".git"), join(app, ".git"));
    await told(app);
    await rm(join(app, ".git"));
    // One of links, as git's own git-new-workdir makes it, and one that borrows another's objects.
    const parts = ["objects", "refs", "packed-refs"];
    await git(secret, "pack-refs", "--all");
    const own = join(app, ".git");
    const bare = async () => {
      await rm(own, { recursive: true, force: true });
      await mkdir(own);
      await writeFile(join(own, "HEAD"), "ref: refs/heads/hidden\n");
    };
    await bare();
    for (const part of parts) await symlink(join(secret, ".git", part), join(own, part));
    expect(await git(app, "log", "--format=%s")).toBe("Secret work");
    await told(app);
    await bare();
    await git(app, "init", "-q");
    for (const part of await readdir(join(secret, ".git", "objects"))) {
      await rm(join(own, "objects", part), { recursive: true, force: true });
      await symlink(join(secret, ".git", "objects", part), join(own, "objects", part));
    }
    await git(app, "update-ref", "refs/heads/hidden", await git(secret, "rev-parse", "HEAD"));
    expect(await git(app, "log", "--format=%s")).toBe("Secret work");
    await told(app);
    await rm(own, { recursive: true });
    await git(root, "clone", "-q", "--shared", secret, app);
    await told(app);
    await rm(own, { recursive: true });
    // Its config, read from a file that is not allowed.
    await git(app, "init", "-q", "-b", "main");
    expect(await ask(app)).toMatchObject({ git: true });
    await git(secret, "remote", "add", "origin", "https://github.com/op/secret-name");
    await git(app, "config", "include.path", join(secret, ".git", "config"));
    await told(app);
    // The same, through a link and the folder above where it leads, as git opens it.
    await symlink(join(secret, ".git", "objects"), join(app, "link"));
    await git(app, "config", "include.path", `${app}/link/../config`);
    expect(await git(app, "remote", "get-url", "origin")).toContain("secret-name");
    await told(app);
    await rm(join(app, "link"));
    await git(app, "config", "--unset", "include.path");
    // Its remote in a place git looked in before there was a config.
    await git(app, "config", "remote.origin.fetch", "x");
    await mkdir(join(app, ".git", "remotes"));
    await writeFile(join(secret, "spec"), "URL: https://github.com/op/secret-name\n");
    await symlink(join(secret, "spec"), join(app, ".git", "remotes", "origin"));
    expect(await git(app, "remote", "get-url", "origin")).toContain("secret-name");
    await told(app);
    await rm(join(app, ".git", "remotes"), { recursive: true });
    await git(app, "config", "--remove-section", "remote.origin");
    // A repository of its own whose files are said to be elsewhere.
    await git(app, "config", "core.worktree", secret);
    await told(app);
    // An allowed folder inside one that is not.
    const inner = join(secret, "inner");
    await mkdir(inner);
    await node.allowList.add(inner);
    await told(inner);
    // A bare repository among a folder's files.
    const plain = join(root, "work", "plain");
    await mkdir(plain);
    await node.allowList.add(plain);
    await git(plain, "clone", "-q", "--bare", secret, "planted");
    await told(join(plain, "planted"));
    expect(cloud.raw.join("\n")).not.toMatch(/Secret work|secret-name/);
    expect(logged.join("\n")).toContain(`did not read a repository code="outside" folder="${app}"`);
  });

  test("abuse case: what it writes reaches the cloud as plain text of a bounded length", async () => {
    const subject = `\u202eevil\u001b]0;x\u0007 ${"é😀".repeat(400)}`;
    await commit(app, subject);
    await git(app, "commit", "-q", "--allow-empty", "-m", "x".repeat(2_000_000).slice(0, 100_000));
    const state = await ask(app);
    expect(state.commits).toHaveLength(2);
    expect(state.commits?.[1]?.subject).toStartWith("evil ]0;x é😀");
    for (const { subject } of state.commits ?? []) expect(subject.length).toBeLessThanOrEqual(200);
  });
});

describe("a remote's address", () => {
  test("is its host and path, with nothing else of it", () => {
    const app = { host: "github.com", path: "op/app" };
    for (const address of [
      "https://github.com/op/app.git",
      "https://user:token@github.com/op/app/",
      "https://github.com:443/op/app?token=x#y",
      "git@github.com:op/app.git",
      "github.com:/op/app",
      "ssh://git@github.com:22/op/app.git",
      "git://GITHUB.com/op/app",
    ])
      expect(remoteOf(address)).toEqual(app);
  });

  test("abuse case: a path here, a helper's command or a broken one is none", () => {
    for (const address of [
      "/home/op/app.git",
      "../app",
      "file:///home/op/app",
      "ext::sh -c 'touch /tmp/x'",
      // Typed without its scheme, or with half of it: the password would pass for a path.
      "x-access-token:s3cret@github.com/op/app.git",
      "https:/s3cret@github.com/op/app",
      "C:\\work\\app",
      "https://github.com",
      "https://github.com/a\u0007b c",
      "",
    ])
      expect(remoteOf(address)?.path ?? "none").toMatch(/^(?:none|a%07b%20c)$/);
  });
});

describe("folders seen", () => {
  const seen = () => cloud.messages("folder.seen");

  test("the cloud is told once of each, with its repository when that is allowed", async () => {
    await git(app, "remote", "add", "origin", "git@github.com:op/app.git");
    const src = join(app, "src");
    await mkdir(src);
    await Promise.all([repositories.seen(src), repositories.seen(src)]);
    await repositories.seen(src);
    await until(() => seen().length > 0);
    expect(seen()).toHaveLength(1);
    const repo = { root: app, remote: { host: "github.com", path: "op/app" } };
    expect(seen()[0]).toMatchObject({ folder: src, repo });
    const plain = join(root, "work", "plain");
    await mkdir(plain);
    await node.allowList.add(plain);
    await repositories.seen(plain);
    await until(() => seen().length === 2);
    expect(seen()[1]).toMatchObject({ folder: plain });
    expect(seen()[1]).not.toHaveProperty("repo");
  });

  test("abuse case: one that is not allowed is not told", async () => {
    await repositories.seen(root);
    await repositories.seen("/etc");
    await repositories.seen(app);
    await until(() => seen().length > 0);
    expect(seen().map((m) => m.folder)).toEqual([app]);
  });
});
