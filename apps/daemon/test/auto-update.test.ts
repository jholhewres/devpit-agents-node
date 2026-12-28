import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { silentLogger } from "@devpit/node-core";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { eventually } from "../../../packages/core/test/fake-cloud.ts";
import {
  AutoUpdate,
  AutoUpdateConsent,
  type AutoUpdateOptions,
  NOTHING,
  noteDone,
  noteFailed,
  offered,
  placeOf,
  updateCheck,
  updateSeen,
} from "../src/auto-update.ts";
import { shownRelease, updateAlone, updateCommand } from "../src/commands/update.ts";
import { type CommandContext, createContext } from "../src/context.ts";
import { layoutAt } from "../src/install.ts";
import { assetName, releaseSource } from "../src/release.ts";
import { RELEASE, ROLLOUT } from "../src/signature.ts";
import { VERSION } from "../src/version.ts";
import { newKey, sign } from "./sign.ts";

const NEW = "99.0.0";
const DAY = 24 * 60 * 60_000;

let dir: string;
let from: string;
let file: string;
let keys: string[];
let ctx: CommandContext;
let said: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-auto-update-"));
  from = join(dir, "release");
  await mkdir(from);
  const made = await newKey(dir);
  file = made.file;
  keys = [made.key];
  said = [];
  ctx = await createContext(
    {
      HOME: dir,
      DEVPIT_NODE_HOME: join(dir, "node"),
      DEVPIT_NODE_UPDATE_FROM: from,
      XDG_CONFIG_HOME: join(dir, "config"),
      PATH: `${join(dir, "bin")}:/usr/bin:/bin`,
    },
    (line) => said.push(line),
    (line) => said.push(line),
  );
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function rollout(percent: number, serial: number, version = NEW, key = file) {
  const text = `${JSON.stringify({ version, percent, serial })}\n`;
  await writeFile(join(from, "ROLLOUT"), text + sign(key, ROLLOUT, text));
}
const offer = (now?: number) =>
  offered(ctx.paths, releaseSource(from), { keys, current: "1.0.0", ...(now ? { now } : {}) });

describe("what is let out to this computer", () => {
  test("a release goes out to a part of the computers at a time, and can be held back", async () => {
    await rollout(0, 1);
    expect(await offer()).toBeUndefined();
    await rollout(100, 2);
    expect(await offer()).toBe(NEW);
    await rollout(0, 3);
    expect(await offer()).toBeUndefined();
    const { seed } = await Bun.file(ctx.paths.updateState).json();
    const place = placeOf(seed, NEW);
    await rollout(place, 4);
    expect(await offer()).toBeUndefined();
    await rollout(place + 1, 5);
    expect(await offer()).toBe(NEW);
    await rollout(100, 6, "1.0.0");
    expect(await offer()).toBeUndefined();
  });

  test("the places of many computers are spread evenly", () => {
    const places = Array.from({ length: 2000 }, (_, i) => placeOf(`computer-${i}`, NEW));
    const first = places.filter((p) => p < 10).length;
    expect(first).toBeGreaterThan(140);
    expect(first).toBeLessThan(260);
    expect(Math.max(...places)).toBeLessThan(100);
  });

  test("abuse case: an older rollout put back, one changed, or one another key signed lets nothing out", async () => {
    await rollout(100, 5);
    const old = await Bun.file(join(from, "ROLLOUT")).text();
    await rollout(0, 6);
    expect(await offer()).toBeUndefined();
    await writeFile(join(from, "ROLLOUT"), old);
    await expect(offer()).rejects.toThrow("older than one already seen");
    await writeFile(join(from, "ROLLOUT"), old.replace('"serial":5', '"serial":9'));
    await expect(offer()).rejects.toThrow("signature");
    await rollout(100, Math.round(Date.now() / 1000) + 9 * 24 * 60 * 60);
    await expect(offer()).rejects.toThrow("in the future");
    const other = await newKey(dir, "other");
    await rollout(100, 9, NEW, other.file);
    await expect(offer()).rejects.toThrow("signature");
    const text = `{"version":"${NEW}","percent":100,"serial":9}\n`;
    await writeFile(join(from, "ROLLOUT"), text + sign(file, RELEASE, text));
    await expect(offer()).rejects.toThrow("signature");
  });

  test("one that was undone here is tried once more a day later, and the web is told", async () => {
    await rollout(100, 1);
    const now = Date.now();
    expect(await updateCheck(ctx)).toBeUndefined();
    // On a server the account cannot change what root installed: it only says so.
    expect(await updateCheck(ctx, NEW)).toMatchObject({
      id: "update",
      fix: "sudo devpit-node update",
    });
    expect(await updateCheck(ctx, VERSION)).toBeUndefined();
    await noteFailed(ctx.paths, NEW, now);
    expect(await offer(now + DAY - 1)).toBeUndefined();
    expect(await offer(now + DAY)).toBe(NEW);
    expect(await updateCheck(ctx)).toEqual({
      id: "update",
      ok: false,
      required: false,
      detail: `${NEW} did not connect on this computer, so it went back to ${VERSION}`,
      fix: "devpit-node update",
    });
    await noteFailed(ctx.paths, NEW, now + DAY);
    expect(await offer(now + 9 * DAY)).toBeUndefined();
    await rollout(100, 2, "99.0.1");
    expect(await offer(now + DAY)).toBe("99.0.1");
  });

  test("its person sees only what is let out to this computer, and what became of it", async () => {
    const seen = (now?: number) => updateSeen(ctx.paths, "1.0.0", now);
    expect(await seen()).toEqual({});
    await rollout(0, 1);
    await offer();
    expect(await seen()).toEqual({});
    await rollout(100, 2);
    await offer();
    expect(await seen()).toEqual({ version: NEW });
    await noteFailed(ctx.paths, NEW);
    expect(await seen()).toEqual({ version: NEW, failed: true });
    // Held back after it was shown.
    await rollout(0, 3);
    await offer();
    expect(await seen()).toEqual({});
    await noteDone(ctx.paths, "1.0.0");
    expect(await seen()).toEqual({ done: true });
    expect(await seen(Date.now() + DAY)).toEqual({});
  });

  test("abuse case: a click installs the version it was shown, from the signed rollout, and no other", async () => {
    const click = (version: string) => shownRelease(ctx, version, "1.0.0", keys);
    await rollout(100, 1);
    expect(await click(NEW)).toMatchObject({ version: NEW });
    // Undone here: a person may ask for it again at once.
    await noteFailed(ctx.paths, NEW);
    expect(await offer()).toBeUndefined();
    expect(await click(NEW)).toMatchObject({ version: NEW });
    await expect(click("98.0.0")).rejects.toThrow("no longer let out");
    for (const more of [["--unsigned"], ["--force"], ["--from", from]])
      expect(await updateCommand(["--offered", NEW, ...more], ctx)).toBe(2);
    await rollout(0, 2);
    await expect(click(NEW)).rejects.toThrow("no longer let out");
    const other = await newKey(dir, "other");
    await rollout(100, 3, NEW, other.file);
    await expect(click(NEW)).rejects.toThrow("signature");
  });
});

describe("when the node updates itself", () => {
  /** A node whose minutes pass one by one. */
  function node(options: Partial<AutoUpdateOptions> = {}) {
    const state = { online: true, idle: true, now: 0, log: [] as string[] };
    let minute = () => {};
    const auto = new AutoUpdate({
      allowed: async () => true,
      idle: () => state.idle,
      connection: {
        get online() {
          return state.online;
        },
        start: () => void state.log.push("online"),
        stop: () => void state.log.push("offline"),
      },
      clock: {
        now: () => state.now,
        every: (_ms, run) => {
          minute = run;
          return { cancel: () => {} };
        },
      },
      logger: silentLogger,
      prepare: async () => {
        state.log.push("prepare");
        return NEW;
      },
      change: async (version) => void state.log.push(`change ${version}`),
      sleep: async () => {},
      ...options,
    });
    const pass = async (minutes: number) => {
      for (let i = 0; i < minutes; i++) {
        state.now += 60_000;
        minute();
        await Bun.sleep(0);
        await Bun.sleep(0);
      }
    };
    return { state, auto, pass };
  }

  test("only after some minutes with nothing to do, and it leaves the cloud before it changes", async () => {
    const { state, pass } = node();
    state.idle = false;
    await pass(60);
    expect(state.log).toEqual([]);
    state.idle = true;
    await pass(2);
    state.idle = false;
    await pass(1);
    state.idle = true;
    await pass(2);
    expect(state.log).toEqual([]);
    await pass(1);
    // Nothing ended this process: it is back, and looks again only hours later.
    expect(state.log).toEqual(["prepare", "offline", `change ${NEW}`, "online"]);
    await pass(120);
    expect(state.log).toHaveLength(4);
  });

  test("work that comes while it is got ready, or as it leaves the cloud, is not cut: it waits", async () => {
    let comes = "ready";
    const made = node({
      prepare: async () => {
        if (comes === "ready") made.state.idle = false;
        return NEW;
      },
      sleep: async () => {
        if (comes === "leaving") made.state.idle = false;
      },
    });
    const { state, pass } = made;
    await pass(10);
    expect(state.log).toEqual([]);
    comes = "leaving";
    state.idle = true;
    await pass(3);
    expect(state.log).toEqual(["offline", "online"]);
    comes = "none";
    state.idle = true;
    await pass(3);
    expect(state.log.slice(2)).toEqual(["offline", `change ${NEW}`, "online"]);
  });

  test("off, offline or ended, it asks for nothing", async () => {
    const off = node({ allowed: async () => false });
    await off.pass(30);
    expect(off.state.log).toEqual([]);
    const away = node();
    away.state.online = false;
    await away.pass(30);
    expect(away.state.log).toEqual([]);
    const ended = node({ change: async () => ended.auto.stop() });
    await ended.pass(10);
    expect(ended.state.log).toEqual(["prepare", "offline"]);
  });

  test("a version is looked for at work and with this turned off, never offline, and a failure is silent", async () => {
    let looks = 0;
    const { state, pass } = node({
      allowed: async () => false,
      look: async () => {
        looks++;
        throw new Error("no internet");
      },
    });
    state.idle = false;
    state.online = false;
    await pass(10);
    expect(looks).toBe(0);
    state.online = true;
    await pass(1);
    expect(looks).toBe(1);
    await pass(179);
    expect(looks).toBe(1);
    await pass(181);
    expect(looks).toBe(2);
    expect(state.log).toEqual([]);
  });

  test("it is on until turned off here; a choice that cannot be read is a no", async () => {
    const consent = new AutoUpdateConsent(ctx.paths.updates);
    expect(await consent.allowed()).toBe(true);
    await consent.set(false);
    expect(await consent.allowed()).toBe(false);
    await writeFile(ctx.paths.updates, "{");
    expect(await consent.allowed()).toBe(false);
  });
});

describe.if(process.platform === "linux" && process.getuid?.() !== 0)("the update itself", () => {
  const asset = assetName("linux", process.arch === "arm64" ? "arm64" : "x64");
  const layout = () => layoutAt(join(dir, "root"));

  /** A node as `update` sees it: says its version, and its status is the file's beside its home. */
  const binary = (version: string, connects = true) =>
    `#!/bin/sh
[ "$1" = --version ] && echo ${version} && exit 0
[ "$2" = dev ] && cat '${dir}/dev-status' && exit 0
[ ${version} = 1.0.0 ] && ! grep -qs restart '${dir}/systemctl' && cat '${dir}/status' && exit 0
echo '{"paired":true,"running":true,"connected":${connects},"version":"${version}"}'
`;

  async function release(version: string, body = binary(version), key = file) {
    const sum = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    await writeFile(join(from, "VERSION"), `${version}\n`);
    await writeFile(join(from, asset), body);
    const sums = `${sum(body)}  ${asset}\n${sum(`${version}\n`)}  VERSION\n`;
    await writeFile(join(from, "SHA256SUMS"), sums);
    await writeFile(join(from, "SHA256SUMS.sig"), sign(key, RELEASE, sums));
    await rollout(100, 1, version);
  }

  beforeEach(async () => {
    const { root, versions, binary: installed } = layout();
    // As a node says that left the cloud to be updated.
    await writeFile(join(dir, "status"), '{"paired":true,"running":false,"connected":false}');
    await mkdir(join(versions, "1.0.0"), { recursive: true });
    await writeFile(join(versions, "1.0.0", "devpit-node"), binary("1.0.0"), { mode: 0o755 });
    Bun.spawnSync(["ln", "-s", "versions/1.0.0", join(root, "current")]);
    const units = join(dir, "config/systemd/user");
    await mkdir(units, { recursive: true });
    await writeFile(join(units, "devpit-node.service"), `ExecStart="${installed}" "run"\n`);
    await fakeBin(
      join(dir, "bin"),
      "systemctl",
      `echo "$@" >> ${dir}/systemctl\necho ActiveState=active\necho NRestarts=0`,
    );
  });

  const now = () => readlink(layout().current);
  const restarts = async () =>
    (
      await Bun.file(join(dir, "systemctl"))
        .text()
        .catch(() => "")
    ).match(/restart/g)?.length ?? 0;

  test("it gets the version ready and touches nothing, then puts it in use", async () => {
    await release(NEW);
    expect(await updateAlone(ctx, layout(), undefined, keys)).toBe(0);
    expect(said).toEqual([NEW]);
    expect([await now(), await restarts()]).toEqual(["versions/1.0.0", 0]);
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(0);
    expect([await now(), await restarts()]).toEqual([`versions/${NEW}`, 1]);
    expect(await updateSeen(ctx.paths, NEW)).toEqual({ done: true });
  }, 20_000);

  test("held back after it was got ready, or turned off here, it is not put in use", async () => {
    await release(NEW);
    expect(await updateAlone(ctx, layout(), undefined, keys)).toBe(0);
    await rollout(0, 2);
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(NOTHING);
    await rollout(100, 3);
    await new AutoUpdateConsent(ctx.paths.updates).set(false);
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(NOTHING);
    expect([await now(), await restarts()]).toEqual(["versions/1.0.0", 0]);
  });

  test("a version that does not connect is undone, and the web will be told", async () => {
    await release(NEW, binary(NEW, false));
    // Its service starts over and over, so nobody waits the whole minute for it.
    await fakeBin(
      join(dir, "bin"),
      "systemctl",
      `echo "$@" >> ${dir}/systemctl
echo ActiveState=active
case "$(readlink ${layout().current})" in *${NEW}) date +NRestarts=%s ;; *) echo NRestarts=0 ;; esac`,
    );
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(1);
    expect([await now(), await restarts()]).toEqual(["versions/1.0.0", 2]);
    expect((await updateCheck(ctx))?.detail).toContain(`${NEW} did not connect`);
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(NOTHING);
    expect(await Bun.file(join(layout().root, "updates.log")).text()).toContain("undone");
  }, 30_000);

  test("abuse case: a release so slow that the node went back to the cloud does not restart it", async () => {
    await release(NEW);
    for (const idle of [true, false]) {
      const back = { paired: true, running: true, connected: true, idle };
      await writeFile(join(dir, "status"), JSON.stringify(back));
      await expect(updateAlone(ctx, layout(), NEW, keys)).rejects.toThrow("went back to its work");
    }
    expect([await now(), await restarts()]).toEqual(["versions/1.0.0", 0]);
  });

  test("the other service of this installation is not restarted at work", async () => {
    await release(NEW);
    const unit = `ExecStart="${layout().binary}" "run"\n`;
    await writeFile(join(dir, "config/systemd/user/devpit-node-dev.service"), unit);
    const status = (idle?: boolean) =>
      writeFile(join(dir, "dev-status"), JSON.stringify({ running: true, idle, version: NEW }));
    for (const idle of [false, undefined]) {
      await status(idle);
      await expect(updateAlone(ctx, layout(), NEW, keys)).rejects.toThrow("is at work");
      expect([await now(), await restarts()]).toEqual(["versions/1.0.0", 0]);
    }
    await status(true);
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(0);
    expect(await restarts()).toBe(2);
  }, 40_000);

  test("a service a drop-in makes run a checkout is left alone, whatever its file says", async () => {
    await release(NEW);
    const { binary: installed } = layout();
    const unit = `ExecStart="${installed}" "run"\n`;
    await writeFile(join(dir, "config/systemd/user/devpit-node-dev.service"), unit);
    // Running, and on a version of its own.
    const dev = { running: true, connected: true, idle: true, version: "9.9.9" };
    await writeFile(join(dir, "dev-status"), JSON.stringify(dev));
    const runs = (path: string) =>
      `ExecStart={ path=${path} ; argv[]=${path} run --service ; ignore_errors=no ; pid=1 }`;
    // The other one has a drop-in too, for something else: it still runs what is installed.
    await fakeBin(
      join(dir, "bin"),
      "systemctl",
      `echo "$@" >> ${dir}/systemctl
echo ActiveState=active
echo NRestarts=0
case "$*" in *node-dev.service*) echo '${runs("/opt/bun dir/bun")}' ;; *) echo '${runs(installed)}' ;; esac`,
    );
    expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(0);
    expect(await now()).toBe(`versions/${NEW}`);
    const asked = await Bun.file(join(dir, "systemctl")).text();
    expect(asked.match(/.*restart .*/g)).toEqual(["--user restart devpit-node.service"]);
  }, 40_000);

  describe("of the node the desktop app runs", () => {
    const home = () => join(dir, "node");
    let app: ReturnType<typeof Bun.spawn> | undefined;
    afterEach(async () => {
      await writeFile(join(dir, "quit"), "");
      const pid = (await Bun.file(join(home(), "state.json")).json()).pid as number;
      try {
        process.kill(pid);
      } catch {
        // It had ended.
      }
      await app?.exited;
    });

    /** A node that runs until it is asked to end; as the one in use before, away from the cloud. */
    const held = (version: string, how: "stays" | "falls" | "hangs" = "stays") =>
      `#!${process.execPath}
import { appendFileSync, chmodSync, readFileSync, writeFileSync } from "node:fs";
import { askInstance, holdInstance } from "${join(import.meta.dir, "../src/instance.ts")}";
const home = "${home()}";
if (process.argv.includes("--version")) console.log("${version}");
else if (process.argv[2] === "run") {
  appendFileSync("${dir}/ran", "${version}\\n");
  const state = (connection) => {
    const all = { pid: process.pid, startedAt: "x", updatedAt: "x", connection, version: "${version}", sessions: 0, turns: 0 };
    writeFileSync(home + "/state.json", JSON.stringify(all));
    chmodSync(home + "/state.json", 0o600);
  };
  state("online");
  if (${how === "falls"}) process.exit(1);
  if (${how === "hangs"}) {
    process.on("SIGTERM", () => {});
    for (;;) await Bun.sleep(1000);
  }
  const held = await holdInstance(home, { pid: process.pid, root: "${layout().root}" });
  setInterval(() => {}, 1000);
  process.on("SIGTERM", async () => {
    state("stopped");
    await held.release();
    process.exit(0);
  });
} else {
  const first = readFileSync("${dir}/ran", "utf8").split("\\n").length < 3;
  const up = !first && (await askInstance(home + "/node.sock")) !== undefined;
  console.log(JSON.stringify({ paired: true, running: up, connected: up, version: "${version}" }));
}
`;

    beforeEach(async () => {
      const { root, versions, binary: installed } = layout();
      await rm(join(dir, "config"), { recursive: true });
      await rm(join(versions, "1.0.0"), { recursive: true });
      await mkdir(join(versions, "1.0.0"));
      await writeFile(join(versions, "1.0.0", "devpit-node"), held("1.0.0"), { mode: 0o755 });
      await mkdir(home(), { recursive: true, mode: 0o700 });
      await writeFile(join(home(), "app.json"), '{"env":{}}', { mode: 0o600 });
      const loop = `while [ ! -e '${dir}/quit' ]; do touch '${home()}/app.log'; '${installed}' run --app; sleep 0.2; done`;
      app = Bun.spawn(["/bin/sh", "-c", loop], { cwd: root });
      await eventually(async () => (await ran()).length === 1);
    });
    const ran = async () =>
      (
        await Bun.file(join(dir, "ran"))
          .text()
          .catch(() => "")
      )
        .split("\n")
        .slice(0, -1);

    test("the app starts the new version, and no service is needed", async () => {
      await release(NEW, held(NEW));
      expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(0);
      expect(await now()).toBe(`versions/${NEW}`);
      expect(await ran()).toEqual(["1.0.0", NEW]);
      expect(await restarts()).toBe(0);
    }, 30_000);

    test("one that does not stay up is undone, and the app has the version before again", async () => {
      await release(NEW, held(NEW, "falls"));
      expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(1);
      expect(await now()).toBe("versions/1.0.0");
      await eventually(async () => (await ran()).at(-1) === "1.0.0");
      expect((await updateCheck(ctx))?.detail).toContain(`${NEW} did not connect`);
    }, 180_000);

    test.skipIf(process.platform !== "linux")(
      "one that hangs is ended by force, and the app has the version before again",
      async () => {
        await release(NEW, held(NEW, "hangs"));
        expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(1);
        expect(await now()).toBe("versions/1.0.0");
        await eventually(async () => (await ran()).at(-1) === "1.0.0");
      },
      180_000,
    );

    test("its app closed meanwhile: the version before stays, and the new one is not said to fail", async () => {
      await release(NEW, held(NEW));
      await writeFile(join(dir, "quit"), "");
      expect(await updateAlone(ctx, layout(), NEW, keys)).toBe(1);
      expect(await now()).toBe("versions/1.0.0");
      expect(await updateCheck(ctx)).toBeUndefined();
      expect(await Bun.file(join(layout().root, "updates.log")).text()).toContain("app closed");
    }, 180_000);

    test("abuse case: a process that only a file names is not ended", async () => {
      await release(NEW, held(NEW));
      const other = Bun.spawn(["sleep", "60"]);
      process.kill((await Bun.file(join(home(), "state.json")).json()).pid);
      await writeFile(join(dir, "quit"), "");
      await app?.exited;
      const state = { ...(await Bun.file(join(home(), "state.json")).json()), pid: other.pid };
      await writeFile(join(home(), "state.json"), JSON.stringify(state));
      await expect(updateAlone(ctx, layout(), NEW, keys)).rejects.toThrow("Neither a service");
      expect(other.exitCode).toBeNull();
      other.kill();
      await writeFile(join(home(), "state.json"), JSON.stringify({ ...state, pid: 999_999_999 }));
    }, 30_000);
  });

  test("abuse case: let out by the project but signed by another, or changed since, it installs nothing", async () => {
    const other = await newKey(dir, "other");
    await release(NEW, binary(NEW), other.file);
    await expect(updateAlone(ctx, layout(), undefined, keys)).rejects.toThrow("signature");
    await release(NEW);
    await writeFile(join(from, asset), `${binary(NEW)}# changed\n`);
    await expect(updateAlone(ctx, layout(), undefined, keys)).rejects.toThrow("checksum");
    await release(NEW);
    await rm(join(from, "SHA256SUMS.sig"));
    await expect(updateAlone(ctx, layout(), NEW, keys)).rejects.toThrow("not signed");
    expect([await now(), await restarts()]).toEqual(["versions/1.0.0", 0]);
  });
});
