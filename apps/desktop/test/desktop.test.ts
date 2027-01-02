import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { eventually, until } from "../../../packages/core/test/fake-cloud.ts";
import { external, IN_TRAY, notify, onlyOne, startAtLogin } from "../src/desktop.ts";
import { HeldNode, openLog } from "../src/held.ts";
import { menuOf, told } from "../src/menu.ts";
import { LocalNode, type Status, shellPath } from "../src/node.ts";
import { wordsFor } from "../src/words.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "devpit-desktop-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

const words = wordsFor({ LANG: "en_US.UTF-8" });
const up: Status = { paired: true, running: true, connected: true, sessions: 2, autostart: true };
const labels = (status: Status | undefined) =>
  menuOf(status, words).flatMap((item) => (item.type === "divider" ? [] : [item.label]));

describe("the tray's menu", () => {
  test("says that something only the person can do waits, and opens the window for it", () => {
    const [, first] = menuOf({ ...up, asked: 1 }, words);
    expect(first).toMatchObject({ label: words.asked, action: "open" });
    expect(labels({ ...up, asked: 0 })).not.toContain(words.asked);
    // From a node that does not say.
    expect(labels(up)).not.toContain(words.asked);
  });

  test("says how the node is", () => {
    expect(told(up, words)).toBe("Connected, 2 open sessions");
    expect(told({ ...up, sessions: 0 }, words)).toBe("Connected");
    expect(told({ ...up, connected: false }, words)).toBe("Offline");
    expect(told({ ...up, running: false, connected: false }, words)).toBe("Stopped");
    expect(told({ paired: false, running: true, connected: false }, words)).toBe("Not paired");
    expect(told(undefined, words)).toBe("Not installed");
    expect(told(up, wordsFor({ LANG: "pt_BR.UTF-8" }))).toBe("Conectado, 2 sessões abertas");
  });

  test("pauses and restarts a running node, starts a stopped one, and neither with no service", () => {
    expect(labels(up)).toEqual([
      "Connected, 2 open sessions",
      "Open the window",
      "Open on the web",
      "Pause the node",
      "Restart the node",
      "Start with the computer",
      "Use the app instead of the service",
      "Quit",
    ]);
    const stopped = labels({ ...up, running: false, connected: false });
    expect(stopped).toContain("Start the node");
    expect(stopped).not.toContain("Restart the node");
    const { autostart: _, ...noService } = up;
    expect(labels(noService)).toEqual([
      "Connected, 2 open sessions",
      "Open the window",
      "Open on the web",
      "Quit",
    ]);
  });
});

test("abuse case: the node is not given a relative folder to find libraries in", async () => {
  const bin = join(home, ".local", "bin");
  await mkdir(bin, { recursive: true });
  await fakeBin(bin, "devpit-node", `echo "[$LD_LIBRARY_PATH]" > ${home}/libraries`);
  const given = async (LD_LIBRARY_PATH: string) => {
    const env = { HOME: home, DEVPIT_NODE_HOME: join(home, "n"), PATH: "/usr/bin:/bin" };
    await mkdir(join(home, "n"), { recursive: true });
    await new LocalNode({ ...env, LD_LIBRARY_PATH }).spawn().exited;
    return (await readFile(join(home, "libraries"), "utf8")).trim();
  };
  expect(await given(".")).toBe("[]");
  expect(await given(".:/opt/lib:")).toBe("[/opt/lib]");
});

describe("a new version", () => {
  test("shows in the menu, unless it was undone here", () => {
    const update = { version: "9.0.0", auto: false };
    expect(labels({ ...up, update })[1]).toBe("Version 9.0.0 is out");
    expect(labels({ ...up, update: { ...update, failed: true } })[1]).toBe("Open the window");
  });

  test("is told once, also after the app opens again", async () => {
    const node = () => new LocalNode({ HOME: home, DEVPIT_NODE_HOME: join(home, "node") });
    // With nowhere to keep it, it would be told again and again.
    expect(node().toTell("9.0.0")).toBe(false);
    await mkdir(join(home, "node"));
    expect(node().toTell("9.0.0")).toBe(true);
    expect(node().toTell("9.0.0")).toBe(false);
    expect(node().toTell("9.0.1")).toBe(true);
  });
});

describe("held by the app", () => {
  const hold = { on: true, finishing: false, autostart: true, back: false };
  const items = (h: typeof hold) =>
    menuOf(up, words, h).flatMap((item) => (item.type === "divider" ? [] : [item.label]));

  test("the menu has no service, and a way back only where there was one", () => {
    expect(items(hold)).toEqual([
      "Connected, 2 open sessions",
      "Open the window",
      "Open on the web",
      "Pause the node",
      "Start with the computer",
      "Quit",
    ]);
    expect(items({ ...hold, back: true })).toContain("Go back to running in the background");
    expect(items({ ...hold, on: false })).toContain("Start the node");
    expect(items({ ...hold, finishing: true })[0]).toBe("Closing when the agents finish");
  });

  /** A node that does as `script` says; what it was started and asked is in `log`. */
  function held(script: string, more: Partial<ConstructorParameters<typeof HeldNode>[0]> = {}) {
    const told = { ended: 0, failing: 0 };
    const node = new HeldNode({
      spawn: () =>
        Bun.spawn(["sh", "-c", `echo start >> ${home}/log; ${script}`], { stdin: "pipe" }),
      changed: () => {},
      ended: () => told.ended++,
      failing: () => told.failing++,
      waits: [20],
      most: 3,
      ...more,
    });
    return { node, told };
  }
  const log = () =>
    readFile(join(home, "log"), "utf8").then(
      (text) => text.trim().split("\n"),
      () => [],
    );
  /** Ends as the node does: on a word, and when nobody holds it. */
  const NODE = `while read -r ask; do echo "$ask" >> "$LOG"; [ "$ask" = quit ] && exit 3; done; echo eof >> "$LOG"`;
  const script = () => NODE.replaceAll("$LOG", `${home}/log`);

  test("while something is done to it, only its window and the web open", () => {
    const enabled = menuOf(up, words, hold, true).flatMap((item) =>
      item.type !== "divider" && item.enabled !== false ? [item.label] : [],
    );
    expect(enabled).toEqual(["Open the window", "Open on the web"]);
  });

  test("quits with all it runs, or stops alone and starts again", async () => {
    const { node, told } = held(script());
    node.start();
    node.start();
    await eventually(async () => (await log()).length === 1);
    expect(await node.stop()).toBe(true);
    expect(node.on).toBe(false);
    node.start();
    await eventually(async () => (await log()).length === 3);
    expect(await node.quit()).toBe(true);
    await Bun.sleep(100);
    expect(await log()).toEqual(["start", "eof", "start", "quit"]);
    expect(told).toEqual({ ended: 0, failing: 0 });
  });

  test("is started again when it ends, and says once that it does not stay up", async () => {
    const { node, told } = held("exit 1");
    node.start();
    await eventually(async () => (await log()).length >= 6);
    expect(told.failing).toBe(1);
    expect(node.steady).toBe(false);
    await node.quit();
    const { length } = await log();
    await Bun.sleep(150);
    expect((await log()).length).toBeLessThanOrEqual(length + 1);
  });

  test("ended by itself once its work did, the app ends too", async () => {
    const { node, told } = held(`read -r ask; echo "$ask" >> ${home}/log; exit 3`);
    node.start();
    node.finish();
    await until(() => told.ended === 1);
    expect(await log()).toEqual(["start", "finish"]);
    expect(node.on).toBe(false);
  });

  test("started again while it still ends, there is one node, and it is the one that quits", async () => {
    const lock = `mkdir ${home}/lock 2>/dev/null || { echo two >> ${home}/log; exit 1; }`;
    const { node, told } = held(
      `${lock}; read -r ask; sleep 0.3; echo "end $ask" >> ${home}/log; rmdir ${home}/lock; exit 3`,
    );
    node.start();
    await eventually(async () => (await log()).length === 1);
    const stopped = node.stop();
    node.start();
    await stopped;
    await eventually(async () => (await log()).length === 3);
    expect(await node.quit()).toBe(true);
    expect(await log()).toEqual(["start", "end ", "start", "end quit"]);
    expect(told.failing).toBe(0);
  });

  test("paused, quitting starts one to end what the last one left", async () => {
    const { node } = held(script());
    node.start();
    await eventually(async () => (await log()).length === 1);
    await node.stop();
    expect(await node.quit()).toBe(true);
    expect(await log()).toEqual(["start", "eof", "start", "quit"]);
  });

  test("paused, quitting when they finish starts one to see to it", async () => {
    const { node, told } = held(script());
    node.start();
    await eventually(async () => (await log()).length === 1);
    await node.stop();
    node.finish();
    await eventually(async () => (await log()).length === 4);
    expect(await log()).toEqual(["start", "eof", "start", "finish"]);
    expect(told.failing).toBe(0);
    // Asked to stay after all, it is paused as it was.
    node.stay();
    await until(() => !node.on);
    await eventually(async () => (await log()).at(-1) === "eof");
  });

  test("one that cannot even start is said once too", async () => {
    let tries = 0;
    const { node, told } = held("", {
      spawn: () => {
        tries++;
        throw new Error("no program");
      },
      waits: [5],
    });
    node.start();
    await until(() => tries >= 6);
    expect(told.failing).toBe(1);
    expect(await node.quit()).toBe(false);
  });

  test("one that does not end in time is killed, and said", async () => {
    const { node } = held("trap '' TERM; exec sleep 60", { endMs: 200 });
    node.start();
    await eventually(async () => (await log()).length === 1);
    expect(await node.quit()).toBe(false);
  });

  test("runs with what its service had, and else with the PATH of the terminals", async () => {
    const shell = await fakeBin(home, "shell", `PATH=/own/bin:rel:/usr/bin:/own/bin; eval "$2"`);
    expect(await shellPath({ SHELL: shell })).toBe("/own/bin:/usr/bin");
    expect(await shellPath({})).toBeUndefined();
    // What its files leave running holds its output open.
    const busy = await fakeBin(home, "busy", `sleep 5 & PATH=/own/bin; eval "$2"`);
    const before = Date.now();
    expect(await shellPath({ SHELL: busy })).toBe("/own/bin");
    expect(Date.now() - before).toBeLessThan(3000);
    const env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: shell };
    const node = new LocalNode(env);
    expect(await node.held()).toBeUndefined();
    await node.take();
    expect(await node.held()).toEqual({ env: { PATH: "/own/bin:/usr/bin" } });
    await writeFile(
      join(home, ".devpit-node", "app.json"),
      JSON.stringify({
        env: { CLAUDE_CONFIG_DIR: "/x/.claude-work" },
        service: { autostart: true },
      }),
    );
    await fakeBin(join(home, ".local", "bin"), "devpit-node", `echo "$* $CLAUDE_CONFIG_DIR" >&2`);
    await node.held();
    await node.spawn().exited;
    expect(await readFile(node.log, "utf8")).toBe("run --app /x/.claude-work\n");
    // A service that named no account: the one this app was started with is not the node's.
    const other = new LocalNode({ ...env, CLAUDE_CONFIG_DIR: "/y/.claude-mine" });
    await writeFile(
      join(home, ".devpit-node", "app.json"),
      JSON.stringify({ env: {}, service: { autostart: true } }),
    );
    await other.held();
    await other.spawn().exited;
    expect(await readFile(node.log, "utf8")).toEndWith("run --app \n");
    expect((await stat(node.log)).mode & 0o777).toBe(0o600);
  });

  test("its log starts anew when it is large, keeping the one before", async () => {
    const path = join(home, "app.log");
    await writeFile(path, "x".repeat(50));
    closeSync(openLog(path, 10));
    expect((await stat(path)).size).toBe(0);
    expect((await stat(`${path}.1`)).size).toBe(50);
  });
});

describe("the node, through its command", () => {
  const node = () => new LocalNode({ HOME: home, PATH: "/usr/bin:/bin" });
  const bin = () => join(home, ".local", "bin");

  test("its status is read though it ends with 1 when unpaired, and nothing is made up", async () => {
    expect(node().binary()).toBeUndefined();
    await fakeBin(
      bin(),
      "devpit-node",
      `echo '{"paired":false,"running":true,"connected":false}'; exit 1`,
    );
    expect(await node().status()).toEqual({ paired: false, running: true, connected: false });
    await fakeBin(bin(), "devpit-node", "echo broken");
    expect(await node().status()).toBeUndefined();
  });

  test("its page is served for the window alone, and ends with it", async () => {
    await fakeBin(
      bin(),
      "devpit-node",
      `echo $$ > ${home}/pid; echo "This node's page: http://127.0.0.1:4321/#tok_en-1"; echo "To pair, approve the code WDJB-MJHT at https://agents.devpit.app/pair?code=WDJB-MJHT"; exec sleep 60`,
    );
    const links: string[] = [];
    const page = await node().openPage((link) => links.push(link));
    expect(page.url).toBe("http://127.0.0.1:4321/#tok_en-1");
    await until(() => links.length === 1);
    expect(links).toEqual(["https://agents.devpit.app/pair?code=WDJB-MJHT"]);
    const pid = Number(await readFile(join(home, "pid"), "utf8"));
    page.close();
    await until(() => !existsSync(`/proc/${pid}`) || process.platform !== "linux");
    await fakeBin(bin(), "devpit-node", "exit 1");
    await expect(node().openPage()).rejects.toThrow("did not open");
  });

  test("the page finds programs where the terminals do, or where the node does", async () => {
    await fakeBin(
      bin(),
      "devpit-node",
      `echo "$PATH" > ${home}/path; echo "This node's page: http://127.0.0.1:4321/#t"; exec sleep 5`,
    );
    const SHELL = await fakeBin(home, "shell", `PATH=/own/bin:/usr/bin:/bin; eval "$2"`);
    const seen = async () => {
      (await new LocalNode({ HOME: home, PATH: "/usr/bin:/bin", SHELL }).openPage()).close();
      return (await readFile(join(home, "path"), "utf8")).trim();
    };
    expect(await seen()).toBe("/own/bin:/usr/bin:/bin");
    await mkdir(join(home, ".devpit-node"), { recursive: true });
    await writeFile(
      join(home, ".devpit-node", "app.json"),
      JSON.stringify({ env: { PATH: "/kept/bin:/usr/bin:/bin" } }),
      { mode: 0o600 },
    );
    expect(await seen()).toBe("/kept/bin:/usr/bin:/bin");
  });

  test("a change of its state is told, and of nothing else", async () => {
    let changes = 0;
    expect(node().watch(() => changes++)).toBe(false);
    await mkdir(join(home, ".devpit-node"));
    expect(node().watch(() => changes++)).toBe(true);
    await writeFile(join(home, ".devpit-node", "other.json"), "{}");
    await Bun.sleep(500);
    expect(changes).toBe(0);
    await writeFile(join(home, ".devpit-node", "state.json"), "{}");
    await until(() => changes === 1);
  });
});

describe("the desktop", () => {
  test("a notice goes out under the app's own name and icon", async () => {
    await fakeBin(home, "gdbus", `printf '%s\\n' "$@" > ${home}/told`);
    const env = { PATH: `${home}:/usr/bin:/bin` };
    expect(await notify(env, 'Version "9"', "Open it.")).toBe(true);
    const told = (await readFile(join(home, "told"), "utf8")).trim().split("\n");
    expect(told.slice(-8)).toEqual([
      ...['"devpit Agents"', "uint32 0", '"devpit-agents"', '"Version \\"9\\""', '"Open it."'],
      ...["@as []", "@a{sv} {}", "int32 -1"],
    ]);
    await fakeBin(home, "gdbus", "exit 1");
    expect(await notify(env, "a", "b")).toBe(false);
  });

  test("starts the app in the tray at a log in, until that is turned off", async () => {
    const file = join(home, ".config", "autostart", "devpit-agents.desktop");
    startAtLogin({ HOME: home }, true);
    expect(await readFile(file, "utf8")).toContain(`Exec=env ${IN_TRAY}=1 devpit-agents\n`);
    startAtLogin({ HOME: home }, false);
    expect(existsSync(file)).toBe(false);
  });

  test("a second app shows the first one's window, and one killed leaves nothing in the way", async () => {
    const env = { XDG_RUNTIME_DIR: home };
    await writeFile(join(home, "devpit-agents-prod.sock"), "");
    let shown = 0;
    expect(await onlyOne(env, () => shown++)).toBe(true);
    Bun.gc(true);
    // From a process of its own, as it is: in this one the race between the two does not show.
    const second = Bun.spawnSync([
      process.execPath,
      "-e",
      `const { onlyOne } = await import(${JSON.stringify(join(import.meta.dir, "../src/desktop.ts"))});
      console.log(await onlyOne({ XDG_RUNTIME_DIR: ${JSON.stringify(home)} }, () => {}));
      process.exit();`,
    ]);
    expect(second.stdout.toString().trim()).toBe("false");
    await until(() => shown === 1);
    expect(await onlyOne({ ...env, DEVPIT_AGENTS_ENV: "dev" }, () => {})).toBe(true);
  });

  test("abuse case: the browser opens only web links", () => {
    expect(external({ url: "https://agents.devpit.app/pair?code=WDJB-MJHT" })).toBe(
      "https://agents.devpit.app/pair?code=WDJB-MJHT",
    );
    expect(external("http://127.0.0.1:5173/pair")).toBe("http://127.0.0.1:5173/pair");
    // What opens it may be a shell's command.
    expect(external("https://x.dev/p?c=$(a)`b`\"'")).toBe("https://x.dev/p?c=%24(a)%60b%60%22%27");
    for (const link of [
      "file:///etc/passwd",
      "javascript:1",
      "http://example.com/",
      "https://a:b@c.d/",
      "",
      1,
      {},
    ])
      expect(external(link)).toBeUndefined();
  });
});
