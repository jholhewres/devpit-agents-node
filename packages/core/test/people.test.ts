import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClosedSessions, type Exec, People, PeopleError } from "@devpit/node-core";
import { bubblewrap, TooBroad, whichFolder } from "../src/people/bubblewrap.ts";
import { loginCommandEnv } from "../src/people/login.ts";
import { tryAttempts, withSockets } from "../src/people/probe.ts";
import { abstractListeners } from "../src/people/scope.ts";
import { tempHome } from "./helpers.ts";

const linux = process.platform === "linux";
let temp: Awaited<ReturnType<typeof tempHome>>;
let root: string;
let claude: string;

beforeEach(async () => {
  temp = await tempHome("dpn-people-");
  root = await realpath(temp.home);
  claude = join(root, "claude");
  await writeFile(claude, "#!/bin/sh\n", { mode: 0o700 });
  await mkdir(join(root, "node"), { mode: 0o700 });
});
afterEach(() => temp.cleanup());

/** A node given to a team, whose barrier and login answer as `exec` says. */
function people(exec: Exec, env: Record<string, string> = {}) {
  return new People({
    dir: join(root, "node", "people"),
    home: join(root, "node"),
    env: { PATH: "/usr/bin:/bin", HOME: root, ...env },
    claudeBin: () => claude,
    self: [process.execPath],
    bwrap: () => "/usr/bin/true",
    exec,
  });
}
const said = (stdout: string, code = 0) => ({ code, stdout, stderr: "", timedOut: false });
const holds: Exec = async (cmd) =>
  said(
    cmd.includes("people-probe") ? "[]" : cmd.includes("status") ? '{"loggedIn":true}' : "",
    cmd[0] === "git" ? 1 : 0,
  );
async function team(exec: Exec = holds, env?: Record<string, string>) {
  const made = people(exec, env);
  await made.give(true);
  await made.look();
  return made;
}
const code = (run: Promise<unknown>) =>
  run.then(
    () => "ran",
    (error) => (error instanceof PeopleError ? error.code : String(error)),
  );

describe("what one person's process sees", () => {
  const view = (write: string[]) => ({
    cwd: "/work/app",
    write,
    read: [],
    tmp: "/p/tmp",
    hidden: ["/home/owner", "/home/owner/.devpit-node"],
    closed: true,
  });

  test("a folder that holds the owner's home or the node's is never shown", () => {
    for (const folder of ["/", "/home", "/home/owner"])
      expect(() => bubblewrap("bwrap", view([folder]))).toThrow(TooBroad);
    expect(bubblewrap("bwrap", view(["/home/owner/work"]))).toContain("/home/owner/work");
  });

  test("a home that is on the PATH is not shown for its programs", () => {
    // Not in `/home`, which a Mac leads elsewhere.
    const home = "/srv/owner";
    const args = bubblewrap("bwrap", { ...view([]), hidden: [home], read: [home, `${home}/bin`] });
    expect(args).toContain(`${home}/bin`);
    expect(args).not.toContain(home);
  });

  test("a folder that holds programs of the computer's is not one to work in", () => {
    const tools = { ...view(["/home/owner/code"]), read: ["/home/owner/code/tools/bin"] };
    expect(() => bubblewrap("bwrap", tools)).toThrow("holds programs");
  });

  test.if(linux)(
    "a folder is known by what it is, and a link in its place is refused",
    async () => {
      const at = join(root, "app");
      await mkdir(at);
      const before = whichFolder(at);
      expect(whichFolder(at)).toEqual(before);
      await rename(at, `${at}-old`);
      await mkdir(at);
      expect(whichFolder(at).is).not.toBe(before.is);
      await rename(at, `${at}-2`);
      await symlink(root, at);
      expect(() => whichFolder(at)).toThrow();
      // Nor one reached through a link above it.
      await symlink(root, join(root, "up"));
      expect(() => whichFolder(join(root, "up", "app-old"))).toThrow("no longer");
    },
  );

  test("a project below /tmp makes no place for itself in the person's own folder", () => {
    expect(bubblewrap("bwrap", view(["/tmp/app"]))).not.toContain("/p/tmp");
    expect(bubblewrap("bwrap", view(["/work/app"]))).toContain("/p/tmp");
  });

  test("its processes end with it, and it has no privilege nor namespace of its own to make", () => {
    const args = bubblewrap("bwrap", view([]));
    for (const flag of ["--unshare-pid", "--die-with-parent", "--disable-userns"])
      expect(args).toContain(flag);
    expect(args.slice(args.indexOf("--cap-drop"))[1]).toBe("ALL");
    expect(args.at(-1)).toBe("--");
  });
});

describe.if(linux)("a computer given to a team", () => {
  test("one that was not is not looked at, and takes no work for a person", async () => {
    let ran = 0;
    const own = people(async () => (ran++, said("[]")));
    expect((await own.look())?.code).toBe("off");
    expect(ran).toBe(0);
    expect(await code(own.of("ana"))).toBe("people_not_apart");
  });

  test.each([
    ["does not start", said("", 1), "barrier_blocked"],
    ["lets something through", said('["a file of another"]'), "barrier_leaks"],
    ["says nothing that can be read", said("?"), "barrier_blocked"],
  ])("whose barrier %s takes no work for a person", async (_, answer, why) => {
    const made = await team(async (cmd) => (cmd.includes("people-probe") ? answer : holds(cmd)));
    expect(made.why?.code).toBe(why as never);
    expect(made.apart).toBe(false);
    expect(await code(made.of("ana"))).toBe("people_not_apart");
  });

  test("whose CLI no longer keeps the login apart takes none either, and never the owner's", async () => {
    const made = await team(async (cmd) =>
      cmd.includes("status") ? said('{"loggedIn":false}') : holds(cmd),
    );
    expect(made.why?.code).toBe("login_missing");
    expect(await code(made.of("ana"))).toBe("people_not_apart");
  });

  test("gives a process nothing of the owner's environment that opens anything", async () => {
    const made = await team(holds, {
      ANTHROPIC_API_KEY: "key",
      GITHUB_TOKEN: "token",
      SSH_AUTH_SOCK: "/run/ssh",
      DOCKER_HOST: "tcp://x",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus",
      LANG: "C.UTF-8",
    });
    const { login } = await made.of("ana");
    expect(login.env.LANG).toBe("C.UTF-8");
    for (const name of ["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "DOCKER_HOST"])
      expect(login.env[name]).toBeUndefined();
    expect(login.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    expect(login.configDir.startsWith(join(root, "node", "people", "each"))).toBe(true);
  });

  test("an agent that asks for another profile alone does not run with the team's login", async () => {
    const made = await team();
    expect(await code(made.of("ana", ["work"]))).toContain("team's login");
    expect(await code(made.of("ana", ["work", "default"]))).toBe("ran");
  });

  test("each has a folder of their own, and a command shows no other's", async () => {
    const made = await team();
    const [ana, bia] = [await made.of("ana"), await made.of("bia")];
    expect(ana.dir).not.toBe(bia.dir);
    expect(ana.dir).not.toContain("ana");
    const line = ana.wrap([claude, "--resume", "x"], ana.place.home).join("\n");
    expect(line).toContain(ana.place.config);
    expect(line).not.toContain(bia.dir);
    // Nor the folder around theirs, where a link could take the place of one of them.
    expect(ana.wrap([claude], ana.place.home)).not.toContain(ana.dir);
  });

  test("a conversation goes on for who began it and for nobody else", async () => {
    const made = await team();
    const [ana, owner] = [await made.of("ana"), join(root, ".claude")];
    for (const [config, id] of [
      [ana.place.config, "hers"],
      [owner, "owners"],
    ] as const) {
      await mkdir(join(config, "projects", "p"), { recursive: true });
      await writeFile(join(config, "projects", "p", `${id}.jsonl`), "{}\n");
    }
    expect(await code(made.checkConversation("hers", "ana", owner))).toBe("ran");
    expect(await code(made.checkConversation("hers", "bia", owner))).toBe(
      "conversation_of_another",
    );
    expect(await code(made.checkConversation("owners", "ana", owner))).toBe(
      "conversation_of_another",
    );
  });

  test("who leaves has their work ended before their folder goes, and only theirs", async () => {
    const made = await team();
    const [ana, bia] = [await made.of("ana"), await made.of("bia")];
    const outside = join(root, "outside");
    await writeFile(outside, "kept");
    await symlink(root, join(ana.place.home, "link"));
    // What a tool closed even to its own account goes too.
    await mkdir(join(ana.place.home, "closed", "in"), { recursive: true });
    await chmod(join(ana.place.home, "closed"), 0o500);
    let during = "";
    await made.left("ana", async () => {
      expect(existsSync(ana.dir)).toBe(true);
      during = await code(made.of("ana"));
    });
    expect(during).toBe("person_leaving");
    expect([existsSync(ana.dir), existsSync(bia.dir), existsSync(outside)]).toEqual([
      false,
      true,
      true,
    ]);
    // It may be told again, and they may come back.
    await made.left("ana", async () => {});
    expect(await code(made.of("ana"))).toBe("ran");
  });

  test("a folder nested past any path's length is deleted too", async () => {
    const made = await team();
    const ana = await made.of("ana");
    const deep =
      'cd "$1"; i=0; while [ $i -lt 60 ]; do mkdir "$2" && cd "$2" || exit 1; i=$((i+1)); done';
    const nested = Bun.spawnSync(["bash", "-c", deep, "bash", ana.place.home, "d".repeat(100)]);
    expect(nested.exitCode).toBe(0);
    await made.left("ana", async () => {});
    expect(await readdir(join(root, "node", "people", "each"))).toEqual([]);
  });

  test("a home among the system's own folders is not one that can be kept apart", async () => {
    const made = people(holds, { HOME: "/usr/share/owner" });
    expect((await made.barrier())?.code).toBe("unsupported_system");
  });

  test("a bubblewrap with no such option is not given it", async () => {
    for (const [help, has] of [
      ["--disable-userns", true],
      ["--unshare-user", false],
    ] as const) {
      const made = await team(async (cmd) => (cmd[1] === "--help" ? said(help) : holds(cmd)));
      expect((await made.of("ana")).wrap([claude], root).includes("--disable-userns")).toBe(has);
    }
  });

  test("one whose work could not be ended keeps their folder, for the cloud to ask again", async () => {
    const made = await team();
    const ana = await made.of("ana");
    const ended = made.left("ana", () => Promise.reject(new Error("still runs")));
    await expect(ended).rejects.toThrow("still runs");
    expect(existsSync(ana.dir)).toBe(true);
  });
});

describe.if(linux)("the attempt to cross the barrier", () => {
  test("finds out a barrier that holds nothing", async () => {
    const theirs = join(root, "theirs");
    await writeFile(theirs, "x");
    const reached = await withSockets(root, true, (sockets) =>
      tryAttempts({
        own: theirs,
        files: [theirs],
        folders: [root],
        link: join(root, "link"),
        sockets,
        pids: "",
      }),
    );
    for (const what of ["by a link", "a folder", "by /proc", "a socket"])
      expect(reached.join()).toContain(what);
  });
});

test.if(linux)(
  "what starts behind the barrier stops when a folder is another by then",
  async () => {
    const main = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;
    const enter = (same: object[]) => {
      const cmd = [process.execPath, main, "people-enter", JSON.stringify(same), "/bin/echo", "in"];
      return Bun.spawnSync(cmd, { stderr: "pipe" });
    };
    const right = whichFolder(root);
    expect(enter([right]).stdout.toString()).toBe("in\n");
    const other = enter([{ ...right, is: "1:1" }]);
    expect([other.stdout.toString(), other.exitCode === 0]).toEqual(["", false]);
  },
);

test.if(linux)("what starts behind the barrier shares no keyring with the rest", () => {
  const main = new URL("../../../apps/daemon/src/main.ts", import.meta.url).pathname;
  // Asks the kernel which keyring its session has; none is made for the question.
  const which = `const { dlopen } = require("bun:ffi");
const c = dlopen("libc.so.6", { syscall: { args: ["i64", "i64", "i64", "i64"], returns: "i64" } });
console.log(String(c.symbols.syscall(${process.arch === "arm64" ? 219 : 250}, 0, -3, 0)));`;
  const ask = [process.execPath, "-e", which];
  const id = (cmd: string[]) => Bun.spawnSync(cmd).stdout.toString().trim();
  const enter = [process.execPath, main, "people-enter", "[]", ...ask];
  const [outside, one, other] = [id(ask), id(enter), id(enter)];
  // Where keyrings cannot be used at all, there is none to share.
  if (outside === "-1") return;
  expect(one).toMatch(/^\d+$/);
  expect(new Set([outside, one, other]).size).toBe(3);
});

test.if(linux)("the probe sees a socket it can reach, also one that closes at once", async () => {
  const own = join(root, "own");
  await writeFile(own, "");
  const found = await withSockets(root, true, (sockets) =>
    Promise.all(
      sockets.map((socket) =>
        tryAttempts({
          own,
          files: [],
          folders: [],
          link: join(root, "link"),
          sockets: [socket],
          pids: "",
        }),
      ),
    ),
  );
  for (const reached of found) expect(reached).toContain("a socket of another");
  // None there, with a file or without, is none reached.
  const none = { own, files: [], folders: [], link: join(root, "link"), pids: "" };
  const sockets = [join(root, "none"), `\0none-${crypto.randomUUID()}`, own];
  expect(await tryAttempts({ ...none, sockets })).not.toContain("a socket of another");
});

test("the login command leaves no trace of the owner's account", async () => {
  const env = await loginCommandEnv(join(root, "login"), join(root, "scratch"), {
    PATH: "/bin",
    CLAUDE_CONFIG_DIR: "/home/owner/.claude",
    ANTHROPIC_API_KEY: "key",
  });
  expect(env.CLAUDE_CONFIG_DIR).toBe(join(root, "scratch"));
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
});

test("the closed sessions of who left are forgotten, and no other", async () => {
  const closed = new ClosedSessions(join(root, "node", "closed.json"));
  const session = (id: string) => ({
    accountId: "a",
    agentId: "g",
    folder: "/w",
    cliSessionId: id,
    transcript: `/c/${id}.jsonl`,
  });
  await closed.keep("s1", { ...session("c1"), personId: "ana" });
  await closed.keep("s2", { ...session("c2"), personId: "bia" });
  await closed.keep("s3", session("c3"));
  await closed.forget("ana");
  expect(await closed.get("s1")).toBeUndefined();
  expect((await closed.get("s2"))?.personId).toBe("bia");
  expect(await closed.get("s3")).toBeDefined();
});

test("the sockets with no file that something listens on are told by name, once each", () => {
  const table = [
    "Num       RefCount Protocol Flags    Type St Inode Path",
    "0000000000000000: 00000002 00000000 00010000 0001 01  3799 @/org/kernel/linux/storage/multipathd",
    "0000000000000000: 00000002 00000000 00010000 0001 01  3800 @/org/kernel/linux/storage/multipathd",
    "0000000000000000: 00000003 00000000 00000000 0001 03  6697 @connected",
    "0000000000000000: 00000002 00000000 00010000 0001 01  6698 /run/with-a-file.sock",
    "",
  ].join("\n");
  expect(abstractListeners(() => table)).toEqual(["@/org/kernel/linux/storage/multipathd"]);
  expect(abstractListeners(() => "")).toEqual([]);
  // What cannot be read is not taken as none.
  expect(
    abstractListeners(() => {
      throw new Error("no /proc");
    }),
  ).toBeUndefined();
});

test.if(linux)(
  "the attempt listens on no such socket where the system cannot hide it",
  async () => {
    const mine = () => abstractListeners()?.filter((name) => opened.includes(name));
    let opened: string[] = [];
    for (const abstract of [true, false])
      await withSockets(root, abstract, async (sockets) => {
        opened = sockets.map((path) => path.replace("\0", "@"));
        expect(mine()?.length).toBe(abstract ? 1 : 0);
      });
  },
);
