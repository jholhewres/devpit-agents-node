import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, renameSync, symlinkSync } from "node:fs";
import { mkdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FoldersFound, FoldersQuery } from "@devpit/protocol";
import { foldersFound } from "@devpit/protocol";
import { AllowList } from "../src/allowlist.ts";
import { nodePaths } from "../src/paths.ts";
import {
  claudeCwd,
  codexCwd,
  FolderSuggestions,
  OutsideFoldersConsent,
  SuggestedFolders,
  type SuggestLimits,
} from "../src/suggestions.ts";
import { tempHome } from "./helpers.ts";

let tmp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let home: string;
let paths: ReturnType<typeof nodePaths>;
let env: Record<string, string | undefined>;

beforeEach(async () => {
  tmp = await tempHome("devpit-suggestions-");
  root = await realpath(tmp.home);
  home = join(root, "home");
  paths = nodePaths(join(home, ".devpit-node"));
  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  // Never this computer's own: every folder looked in is under the home made here.
  env = { HOME: home };
});
afterEach(() => tmp.cleanup());

const SECRET = "the words of a conversation";
const line = (value: object) => `${JSON.stringify(value)}\n`;
const day = (n: number) => new Date(Date.UTC(2026, 10, n, 12));

async function put(file: string, text: string, at = day(1)): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  await utimes(file, at, at);
  return file;
}
const claude = (cwd: string, { slug = "-p", id = "s1", at = day(1), base = "" } = {}) =>
  put(
    join(base || join(home, ".claude"), "projects", slug, `${id}.jsonl`),
    line({ type: "summary", summary: SECRET }) +
      line({ type: "user", cwd, message: { role: "user", content: SECRET } }),
    at,
  );
const codex = (cwd: string, { id = "a", at = day(1), base = "", date = "2026/11/01" } = {}) =>
  put(
    join(base || join(home, ".codex"), "sessions", date, `rollout-${id}.jsonl`),
    line({ type: "session_meta", payload: { id, cwd, instructions: SECRET } }) +
      line({ type: "message", payload: { text: SECRET } }),
    at,
  );
async function folder(...names: string[]): Promise<string> {
  const path = join(home, ...names);
  await mkdir(path, { recursive: true });
  return path;
}
async function repository(...names: string[]): Promise<string> {
  const path = await folder(...names);
  await put(join(path, ".git", "HEAD"), "ref: refs/heads/main\n");
  return path;
}
const search = (limits: Partial<SuggestLimits> = {}, more = {}) =>
  new FolderSuggestions({ paths, env, limits, ...more });
const find = async (limits: Partial<SuggestLimits> = {}) =>
  search({ ms: 20_000, ...limits }).find();
const pathsFound = async () => (await find()).folders.map((f) => f.path);

describe("a session's line", () => {
  test("Claude Code's gives its own cwd, never one said inside the conversation", () => {
    expect(claudeCwd('{"type":"user","cwd":"/work/app"}')).toBe("/work/app");
    for (const other of [
      '{"type":"user","message":{"cwd":"/work/fake"}}',
      '{"type":"user","message":{"content":"{\\"cwd\\":\\"/work/fake\\"}"}}',
      '{"toolUseResult":{"cwd":"/work/fake"}}',
      '{"cwd":"work/app"}',
      '{"cwd":7}',
      '{"cwd":"/work/app"',
      '[{"cwd":"/work/app"}]',
      "null",
      "",
    ])
      expect(claudeCwd(other)).toBeUndefined();
  });

  test("Codex's gives the one of its session_meta alone", () => {
    expect(codexCwd('{"type":"session_meta","payload":{"cwd":"/work/app"}}')).toBe("/work/app");
    for (const other of [
      '{"type":"message","payload":{"cwd":"/work/fake"}}',
      '{"type":"session_meta","cwd":"/work/fake"}',
      '{"type":"session_meta","payload":null}',
      '{"type":"session_meta","payload":{"git":{"cwd":"/work/fake"}}}',
      '{"type":"session_meta","payload":{"cwd":"../app"}}',
      "{",
    ])
      expect(codexCwd(other)).toBeUndefined();
  });
});

describe("the folders found", () => {
  test("come from both CLIs, joined by their real path, the latest used first", async () => {
    const [app, api] = [await folder("work", "app"), await folder("work", "api")];
    await symlink(app, join(home, "shortcut"));
    await claude(app, { at: day(2) });
    await codex(join(home, "shortcut"), { at: day(5) });
    await claude(api, { slug: "-api", at: day(3) });
    expect(await find()).toEqual({
      folders: [
        { path: app, sources: ["claude", "codex"], usedAt: day(5).toISOString() },
        { path: api, sources: ["claude"], usedAt: day(3).toISOString() },
      ],
      partial: false,
    });
  });

  test("the name of a folder in projects says nothing: two paths may share it", async () => {
    const [dashed, nested] = [await folder("work", "my-app"), await folder("work", "my", "app")];
    const slug = dashed.replaceAll("/", "-");
    await claude(dashed, { slug, id: "one" });
    await claude(nested, { slug, id: "two" });
    expect((await pathsFound()).sort()).toEqual([nested, dashed].sort());
    // Nor is it a folder when its sessions name none.
    await put(join(home, ".claude", "projects", "-etc", "s.jsonl"), line({ type: "user" }));
    expect(await pathsFound()).toHaveLength(2);
  });

  test("a form it does not know, a broken line or none at all gives no folder and no error", async () => {
    expect(await find()).toEqual({ folders: [], partial: false });
    const app = await folder("work", "app");
    const file = (name: string) => join(home, ".claude", "projects", name, "s.jsonl");
    await put(file("-a"), "not json\n\u0000\u0001\n");
    await put(file("-b"), "");
    await put(file("-c"), line({ workspace: app }));
    await put(file("-d"), `{"cwd":\n${line({ cwd: app })}`);
    await put(
      join(home, ".codex", "sessions", "2026", "11", "01", "rollout-x.jsonl"),
      line({ v: 2 }),
    );
    await put(join(home, ".codex", "sessions", "index.db"), "x");
    // The broken line of the last one hides nothing after it.
    expect(await find()).toMatchObject({ folders: [{ path: app }], partial: false });
    // A whole line needs no line break after it.
    await put(file("-d"), JSON.stringify({ cwd: app }));
    expect(await pathsFound()).toEqual([app]);
    await rm(join(home, ".codex"), { recursive: true });
    await put(join(home, ".codex"), "a file");
    expect(await pathsFound()).toEqual([app]);
  });

  test("what is no project is left out: gone, a file, the home, a disk, the node's, a CLI's, temporary", async () => {
    const [inNode, inClaude, inCodex] = [
      await folder(".devpit-node", "agents", "a1"),
      await folder(".claude", "plugins", "x"),
      await folder(".codex", "x"),
    ];
    const scratch = join(root, "scratch");
    await mkdir(scratch);
    const file = await put(join(home, "notes.md"), "x");
    const all = [join(home, "gone"), file, home, root, "/", inNode, inClaude, inCodex, scratch];
    for (const [i, cwd] of all.entries()) await claude(cwd, { slug: `-${i}` });
    await claude("/work/\u001b[2Japp", { slug: "-escape" });
    expect(await find()).toEqual({ folders: [], partial: false });
  });

  test("a folder of a repository is its root; the home's own repository takes in none", async () => {
    const app = await repository("work", "app");
    const notes = await folder("notes");
    await put(join(home, ".git", "HEAD"), "ref: refs/heads/main\n");
    await folder("work", "app", "src", "ui");
    // An empty `.git` makes no repository.
    await folder("work", "app", "src", ".git");
    await claude(join(app, "src", "ui"), { slug: "-ui" });
    await claude(notes, { slug: "-notes" });
    expect((await pathsFound()).sort()).toEqual([notes, app].sort());
  });

  test("a worktree is its main checkout, when git's files on both sides say so", async () => {
    const app = await repository("work", "app");
    const other = await repository("work", "other");
    const tree = async (name: string, back: string, relative = false) => {
      const [at, own] = [await folder("trees", name), join(app, ".git", "worktrees", name)];
      const led = relative ? join("..", "..", "work", "app", ".git", "worktrees", name) : own;
      await put(join(at, ".git"), `gitdir: ${led}\n`);
      await put(join(own, "gitdir"), `${back}\n`);
      await put(join(own, "commondir"), "../..\n");
      return at;
    };
    const good = await tree("good", join(home, "trees", "good", ".git"));
    const near = await tree("near", join(home, "trees", "near", ".git"), true);
    for (const [i, cwd] of [good, near].entries()) await claude(cwd, { slug: `-${i}` });
    expect(await pathsFound()).toEqual([app]);
    // A submodule, a file that says nothing, and one that claims a repository it is not of.
    const planted = await tree("planted", join(home, "trees", "good", ".git"));
    const module = await folder("work", "other", "lib");
    await put(join(module, ".git"), `gitdir: ${join(other, ".git", "modules", "lib")}\n`);
    const odd = await folder("work", "odd");
    await put(join(odd, ".git"), "x".repeat(10_000));
    for (const [i, cwd] of [planted, module, odd].entries()) await claude(cwd, { slug: `-x${i}` });
    expect((await pathsFound()).sort()).toEqual([app, planted, module, odd].sort());
  });

  test("the CLIs' folders are those the node uses and the operator's own; CODEX_HOME is taken", async () => {
    const [app, api, web] = [await folder("app"), await folder("api"), await folder("web")];
    await claude(app);
    await claude(api, { base: join(home, "profile") });
    await codex(web, { base: join(home, "codex-home") });
    env = { ...env, CLAUDE_CONFIG_DIR: join(home, "profile") };
    expect((await pathsFound()).sort()).toEqual([api, app].sort());
    env = { ...env, CODEX_HOME: join(home, "codex-home") };
    expect((await pathsFound()).sort()).toEqual([api, app, web].sort());
  });
});

describe("abuse cases on the disk", () => {
  test("a CLI's folder may be a link; nothing under it is followed through one", async () => {
    const [app, bait] = [await folder("app"), await folder("bait")];
    await claude(app, { base: join(home, "dotfiles", "claude") });
    await symlink(join(home, "dotfiles", "claude"), join(home, ".claude"));
    const outside = join(root, "elsewhere");
    const kept = await claude(bait, { base: outside });
    const projects = join(home, "dotfiles", "claude", "projects");
    await symlink(dirname(kept), join(projects, "-linked"));
    await symlink(kept, join(projects, "-p", "linked.jsonl"));
    await symlink(join(outside, "projects"), join(home, "projects-link"));
    await mkdir(join(home, ".codex"));
    await codex(bait, { base: outside });
    await symlink(join(outside, "sessions"), join(home, ".codex", "sessions"));
    expect(await pathsFound()).toEqual([app]);
    // `projects` itself is under the root too.
    await rename(projects, join(home, "moved"));
    await symlink(join(home, "moved"), projects);
    expect(await pathsFound()).toEqual([]);
  });

  test("abuse case: a folder that becomes a link while the node looks leads it nowhere", async () => {
    const bait = await folder("bait");
    await claude(await folder("app"));
    const place = join(home, ".claude", "projects", "-p");
    const outside = dirname(await claude(bait, { base: join(root, "elsewhere") }));
    let swapped = 0;
    // At each moment of the look at which it could be done.
    for (let at = 1; at <= 40; at++) {
      let calls = 0;
      const now = () => {
        if (++calls === at) {
          renameSync(place, `${place}-away`);
          symlinkSync(outside, place);
          swapped++;
        }
        return 0;
      };
      const { folders } = await search({}, { now }).find();
      expect(folders.map((f) => f.path)).not.toContain(bait);
      if (existsSync(`${place}-away`)) {
        await rm(place);
        await rename(`${place}-away`, place);
      }
    }
    expect(swapped).toBeGreaterThan(5);
  });

  test("a pipe is not waited for", async () => {
    const app = await folder("app");
    await claude(app);
    const projects = join(home, ".claude", "projects");
    await mkdir(join(projects, "-q"));
    for (const pipe of [join(projects, "-p", "pipe.jsonl"), join(projects, "-q", "s.jsonl")])
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    // And one where git keeps a file.
    expect(Bun.spawnSync(["mkfifo", join(app, ".git")]).exitCode).toBe(0);
    expect(await pathsFound()).toEqual([app]);
  }, 5000);

  test("a line that never ends is given up on, and the rest is still read", async () => {
    const [app, big] = [await folder("app"), await folder("big")];
    await claude(app, { slug: "-app" });
    const huge = line({ type: "user", text: "x".repeat(300 * 1024) }) + line({ cwd: big });
    await put(join(home, ".claude", "projects", "-big", "s.jsonl"), huge, day(9));
    expect(await find()).toMatchObject({ folders: [{ path: app }], partial: true });
    // Codex's first line alone counts, whatever the next ones say.
    await rm(join(home, ".claude", "projects", "-big"), { recursive: true });
    const late = line({ type: "event" }) + line({ type: "session_meta", payload: { cwd: big } });
    await put(join(home, ".codex", "sessions", "2026", "11", "01", "rollout-z.jsonl"), late);
    expect(await find()).toMatchObject({ folders: [{ path: app }], partial: false });
  });
});

describe("limits", () => {
  test("each one cuts the oldest and says so", async () => {
    const all: string[] = [];
    for (let n = 1; n <= 4; n++) {
      all.unshift(await folder(`p${n}`));
      await claude(all[0] as string, { slug: `-${n}`, at: day(n) });
      const projects = join(home, ".claude", "projects", `-${n}`);
      await utimes(projects, day(n), day(n));
    }
    expect(await find()).toMatchObject({ partial: false });
    const cut = await find({ claudeFolders: 2 });
    expect(cut.folders.map((f) => f.path)).toEqual(all.slice(0, 2));
    expect(cut.partial).toBe(true);
    expect((await find({ totalBytes: 200 })).partial).toBe(true);
    // Time: a clock that goes past the limit while it reads.
    let clock = 0;
    const slow = await search({ ms: 24 }, { now: () => clock++ }).find();
    expect(slow.partial).toBe(true);
    expect(slow.folders.length).toBeLessThan(4);
  });

  test("a folder of any number of sessions is not read to its end", async () => {
    const app = await folder("app");
    for (let n = 0; n < 300; n++) await claude(app, { id: `s${n}` });
    let clock = 0;
    const { partial } = await search({ ms: 100 }, { now: () => clock++ }).find();
    expect(partial).toBe(true);
    // Half the time is for looking what there is: 300 names alone would be past it all.
    expect(clock).toBeLessThan(150);
  });

  test("three sessions of a folder of projects, and 500 of Codex's by default", async () => {
    const all = await Promise.all([1, 2, 3, 4].map((n) => folder(`p${n}`)));
    for (const [i, cwd] of all.entries()) await claude(cwd, { id: `s${i}`, at: day(i + 1) });
    const three = await find();
    expect(three.folders.map((f) => f.path)).toEqual(all.slice(1).reverse());
    expect(three.partial).toBe(true);
    await rm(join(home, ".claude"), { recursive: true });
    for (const [i, cwd] of all.entries())
      await codex(cwd, { id: `${i}`, date: `2026/11/0${i + 1}`, at: day(i + 1) });
    const two = await find({ codexFiles: 2 });
    expect(two.folders.map((f) => f.path)).toEqual(all.slice(2).reverse());
    expect(two.partial).toBe(true);
  });

  test("one look at a time: who asks meanwhile shares it", async () => {
    await claude(await folder("app"));
    const suggestions = search();
    const [one, two] = [suggestions.find(), suggestions.find()];
    expect(two).toBe(one);
    await one;
    expect(suggestions.find()).not.toBe(one);
  });
});

describe("what the cloud is told", () => {
  const said: (FoldersFound | { type: "error"; subject?: string; code: string })[] = [];
  const logged: string[] = [];
  let announced: string[];
  let consent: OutsideFoldersConsent;
  let ask: (query: object) => Promise<unknown>;
  let open: string;
  let closed: string;

  const serve = async (suggestions = search({ ms: 20_000 })) => {
    const allowList = new AllowList(paths.allowlist, paths.home, home);
    await allowList.load();
    consent = new OutsideFoldersConsent(paths.folderSuggestions);
    [said.length, logged.length, announced] = [0, 0, []];
    const log = (message: string, fields?: object) => {
      logged.push(`${message} ${JSON.stringify(fields ?? {})}`);
    };
    new SuggestedFolders({
      node: {
        allowList,
        announce: (capability: string) => announced.push(capability),
        on: ((_: string, handler: (query: object) => Promise<unknown>) => {
          ask = handler;
        }) as never,
        sendNow: (message: unknown) => {
          said.push(message as FoldersFound);
          return true;
        },
        sendError: ({ code }: { code: string }, _re?: string, subject?: string) => {
          said.push({ type: "error", code, ...(subject ? { subject } : {}) });
          return true;
        },
      } as never,
      suggestions,
      consent,
      logger: { debug: log, info: log, warn: log, error: log } as never,
    });
    return allowList;
  };
  const query: FoldersQuery = { v: 1, type: "folders.query", id: "m1", queryId: "q1" };
  const answer = async (more: object = {}) => {
    await ask({ ...query, ...more });
    return said.at(-1) as FoldersFound;
  };

  beforeEach(async () => {
    const list = new AllowList(paths.allowlist, paths.home, home);
    open = await repository("work", "app");
    closed = await repository("private", "diary");
    await list.setAutomatic(false);
    await list.add(join(home, "work"));
    await claude(open, { slug: "-app", at: day(1) });
    await claude(closed, { slug: "-diary", at: day(2) });
    await serve();
  });

  test("by default the open folders, and of the others only how many", async () => {
    expect(announced).toEqual(["folders.suggest"]);
    expect(await consent.allowed()).toBe(false);
    expect(await answer()).toEqual({
      v: 1,
      type: "folders.found",
      re: "m1",
      queryId: "q1",
      folders: [{ path: open, sources: ["claude"], usedAt: day(1).toISOString(), allowed: true }],
      outside: 1,
      partial: false,
    });
    expect(JSON.stringify([said, logged])).not.toContain("diary");
  });

  test("with the operator's consent the others are named and marked; taken back, only counted", async () => {
    await consent.set(true);
    const told = await answer();
    expect(told.folders.map(({ path, allowed }) => [path, allowed])).toEqual([
      [open, true],
      [closed, false],
    ]);
    expect(told.outside).toBe(1);
    await consent.set(false);
    const after = await answer();
    expect(after).toMatchObject({ folders: [{ path: open }], outside: 1 });
    expect(JSON.stringify(after)).not.toContain("diary");
    // Even when it is taken back while the node looks.
    await consent.set(true);
    const late = {
      find: async () => {
        const found = await search({ ms: 20_000 }).find();
        await consent.set(false);
        return found;
      },
    };
    await serve(late as never);
    expect(JSON.stringify(await answer())).not.toContain("diary");
  });

  test("abuse case: nothing in the cloud's question turns it on, nor does a consent it cannot read", async () => {
    const asked = { outside: true, consent: true, allowed: true, folder: closed, all: true };
    expect(await answer(asked)).toMatchObject({ folders: [{ path: open }], outside: 1 });
    for (const text of ["{", "true", '{"outside":"yes"}', "{}"]) {
      await writeFile(paths.folderSuggestions, text);
      expect(await consent.allowed()).toBe(false);
      expect(JSON.stringify(await answer())).not.toContain("diary");
    }
    await rm(paths.folderSuggestions);
    expect(await Bun.file(paths.folderSuggestions).exists()).toBe(false);
  });

  test("abuse case: a link in an open folder that leads out of it is a folder outside", async () => {
    await symlink(closed, join(open, "link"));
    await rm(join(home, ".claude", "projects", "-diary"), { recursive: true });
    await claude(join(open, "link"), { slug: "-link" });
    expect(await answer()).toMatchObject({ folders: [{ path: open }], outside: 1 });
    expect(JSON.stringify(said)).not.toMatch(/diary|link/);
  });

  test("a folder taken off the list while the node looks is not named, though the node has not noticed", async () => {
    const list = await serve({
      find: async () => {
        const found = await search({ ms: 20_000 }).find();
        const other = new AllowList(paths.allowlist, paths.home, home);
        expect(await other.remove(join(home, "work"))).toBe(true);
        return found;
      },
    } as never);
    expect(await answer()).toMatchObject({ folders: [], outside: 2 });
    expect(list.check(open).ok).toBe(true);
    // And one whose list is gone or cannot be read tells nothing.
    for (const spoil of [() => writeFile(paths.allowlist, "{"), () => rm(paths.allowlist)]) {
      await spoil();
      await answer();
      expect(said.at(-1)).toMatchObject({ type: "error", code: "folders_failed" });
    }
    expect(JSON.stringify([said, logged])).not.toContain(home);
  });

  test("abuse case: a folder outside that becomes a link into an open one keeps its name to itself", async () => {
    await serve({
      find: async () => {
        const found = await search({ ms: 20_000 }).find();
        await rename(closed, `${closed}-away`);
        await symlink(open, closed);
        return found;
      },
    } as never);
    expect(await answer()).toMatchObject({ folders: [{ path: open }], outside: 1 });
    expect(JSON.stringify(said)).not.toContain("diary");
  });

  test("the root of a repository is what is judged, not the folder in it that was opened", async () => {
    const mono = await repository("mono");
    const part = await folder("mono", "part");
    const list = await serve();
    await list.add(part);
    await claude(part, { slug: "-part" });
    const told = await answer();
    expect(told.outside).toBe(2);
    expect(JSON.stringify(told)).not.toContain(mono);
  });

  test("nothing of a conversation leaves, in the answer or the log, and the list opens no more", async () => {
    await consent.set(true);
    const told = await answer();
    expect(foldersFound.safeParse(told).success).toBe(true);
    for (const f of told.folders)
      expect(Object.keys(f).sort()).toEqual(["allowed", "path", "sources", "usedAt"]);
    expect(JSON.stringify([said, logged])).not.toContain(SECRET);
    const list = new AllowList(paths.allowlist, paths.home, home);
    await list.load();
    expect(list.listed()).toEqual([join(home, "work")]);
    expect(list.automatic).toBe(false);
  });

  test("at most 100 are named, the open ones first, and all are counted", async () => {
    await consent.set(true);
    const used = (path: string) => ({ path, sources: ["claude"], usedAt: day(1).toISOString() });
    const folders = [
      ...Array.from({ length: 150 }, (_, i) => used(join(home, "private", `n${i}`))),
      used(open),
    ];
    await serve({ find: async () => ({ folders, partial: false }) } as never);
    const told = await answer();
    expect(told.folders).toHaveLength(100);
    expect(told.folders[0]?.path).toBe(open);
    expect(told).toMatchObject({ outside: 150, partial: true });
  });

  test("a look that fails is an error of that question, and names no folder", async () => {
    const error = Object.assign(new Error(`EIO: ${closed}`), { code: "EIO" });
    await serve({ find: () => Promise.reject(error) } as never);
    await answer();
    expect(said.at(-1)).toEqual({ type: "error", code: "folders_failed", subject: "q1" });
    expect(logged.join()).toContain("EIO");
    expect(logged.join()).not.toContain("diary");
  });
});
