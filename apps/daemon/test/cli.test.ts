import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Diagnosis, resolveCloud } from "@devpit/node-core";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { FakeCloud, until } from "../../../packages/core/test/fake-cloud.ts";
import { accountEnv, step, systemdUnit } from "../src/commands/service.ts";
import { type CommandContext, createContext, takeEnvFlag } from "../src/context.ts";
import { holdInstance, instanceAlive } from "../src/instance.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;
let dir: string;
let home: string;
let bin: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-cli-"));
  home = join(dir, "node");
  bin = join(dir, "bin");
  // Never this computer's own: an install turns linger on.
  await fakeBin(bin, "loginctl", "exit 0");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

function cli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync([process.execPath, main, ...args], {
    env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env },
  });
  return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

async function pairedHome(cloud = "ws://127.0.0.1:9/node") {
  // 0600, as pairing writes it: the node refuses a credentials file others could change.
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, "credentials.json"),
    JSON.stringify({
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud,
      pairedAt: "2026-12-11T00:00:00.000Z",
    }),
    { mode: 0o600 },
  );
}

describe("service", () => {
  test("service install writes a unit that runs <binary> run with Restart=always and calls systemctl --user", async () => {
    const calls = join(dir, "calls.log");
    await fakeBin(bin, "systemctl", `echo "$@" >> ${calls}`);
    const r = cli(["service", "install"], {
      XDG_CONFIG_HOME: join(dir, "config"),
      DEVPIT_NODE_PLATFORM: "linux",
    });
    expect(r.code).toBe(0);
    const unit = await readFile(
      join(dir, "config", "systemd", "user", "devpit-node.service"),
      "utf8",
    );
    expect(unit).toContain(
      `ExecStart="${process.execPath}" "${main}" "--env" "prod" "run" "--service"`,
    );
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("StartLimitIntervalSec=0");
    // A restart ends the node alone, so its tmux sessions outlive it.
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain("After=network-online.target");
    expect(unit).not.toContain("User=");
    expect(unit).toContain(`Environment="DEVPIT_NODE_HOME=${home}"`);
    expect(await readFile(calls, "utf8")).toBe(
      "--user daemon-reload\n--user enable devpit-node.service\n--user restart devpit-node.service\n",
    );
  });

  test("each environment has its own unit, and the unit keeps the Claude Code profile it was installed with", async () => {
    await fakeBin(bin, "systemctl", "exit 0");
    const config = join(dir, "config");
    const profile = join(dir, ".claude-work");
    const env = { XDG_CONFIG_HOME: config, DEVPIT_NODE_PLATFORM: "linux", DEVPIT_NODE_HOME: "" };
    expect(
      cli(["--env", "dev", "service", "install"], { ...env, CLAUDE_CONFIG_DIR: profile }).code,
    ).toBe(0);
    expect(cli(["service", "install"], env).code).toBe(0);
    const unit = (name: string) => readFile(join(config, "systemd", "user", name), "utf8");
    const dev = await unit("devpit-node-dev.service");
    expect(dev).toContain('"--env" "dev" "run" "--service"');
    expect(dev).toContain("Description=devpit Agents node (dev)");
    expect(dev).toContain(`Environment="CLAUDE_CONFIG_DIR=${profile}"`);
    const prod = await unit("devpit-node.service");
    expect(prod).toContain('"--env" "prod" "run" "--service"');
    expect(prod).not.toContain("CLAUDE_CONFIG_DIR");
    // Removing one leaves the other.
    expect(cli(["--env", "dev", "service", "uninstall"], env).code).toBe(0);
    expect(
      await Bun.file(join(config, "systemd", "user", "devpit-node-dev.service")).exists(),
    ).toBe(false);
    expect(await Bun.file(join(config, "systemd", "user", "devpit-node.service")).exists()).toBe(
      true,
    );
  });

  test("service status says whether it runs and starts at boot", async () => {
    const env = { XDG_CONFIG_HOME: join(dir, "config"), DEVPIT_NODE_PLATFORM: "linux" };
    const none = cli(["service", "status"], env);
    expect(none.code).toBe(1);
    expect(none.out).toContain("not installed");
    await fakeBin(
      bin,
      "systemctl",
      `[ "$2" = show ] && printf 'ActiveState=active\\nUnitFileState=disabled\\nNRestarts=3\\n'; exit 0`,
    );
    expect(cli(["service", "install"], env).code).toBe(0);
    const up = cli(["service", "status"], env);
    expect(up.code).toBe(0);
    expect(up.out).toContain("devpit-node.service (user)");
    expect(up.out).toContain("active, restarted 3 times");
    expect(up.out).toContain("At boot:    no");
    await fakeBin(
      bin,
      "systemctl",
      `[ "$2" = show ] && printf 'ActiveState=failed\\nUnitFileState=enabled\\nNRestarts=0\\n'; exit 0`,
    );
    expect(cli(["service", "status"], env).code).toBe(1);
  });

  describe("starting by itself, with a systemd that remembers", () => {
    const env = () => ({ XDG_CONFIG_HOME: join(dir, "config"), DEVPIT_NODE_PLATFORM: "linux" });
    const asked = async () => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
    beforeEach(() =>
      fakeBin(
        bin,
        "systemctl",
        `case "$2" in
  show) printf 'ActiveState=active\\nUnitFileState=%s\\nNRestarts=0\\n' "$(cat ${dir}/file)"; exit 0 ;;
  enable | disable) echo "$2d" > ${dir}/file ;;
esac
echo "$@" >> ${dir}/calls`,
      ),
    );

    test("turned off, it is not enabled at boot, and what runs goes on; turned on, it is again", async () => {
      expect(cli(["service", "install"], env()).code).toBe(0);
      await rm(join(dir, "calls"));
      expect(cli(["config", "set", "autostart", "off"], env()).code).toBe(0);
      expect(cli(["service", "status"], env()).out).toContain("At boot:    no");
      expect(cli(["config", "set", "autostart", "on"], env()).code).toBe(0);
      expect(await asked()).toEqual([
        "--user disable devpit-node.service",
        "--user enable devpit-node.service",
      ]);
      expect(cli(["config", "set", "autostart", "maybe"], env()).code).toBe(1);
    });

    test("moved to the app, the service goes and what it ran with is kept; moved back, it is as before", async () => {
      const profile = join(dir, '.claude "50%" work');
      const unit = join(dir, "config", "systemd", "user", "devpit-node.service");
      const app = join(home, "app.json");
      const mine = { ...env(), CLAUDE_CONFIG_DIR: profile };
      await mkdir(profile, { recursive: true, mode: 0o700 });
      expect(cli(["service", "from-app"], env()).code).toBe(1);
      expect(cli(["service", "to-app"], env()).code).toBe(1);
      expect(cli(["service", "install", "--no-autostart"], mine).code).toBe(0);
      const before = await readFile(unit, "utf8");
      await rm(join(dir, "calls"));

      expect(cli(["service", "to-app"], env())).toMatchObject({ code: 0, err: "" });
      expect((await asked()).slice(0, 2)).toEqual([
        "--user stop devpit-node.service",
        "--user disable --now devpit-node.service",
      ]);
      expect(await Bun.file(unit).exists()).toBe(false);
      expect(await Bun.file(app).json()).toEqual({
        env: { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_CONFIG_DIR: profile, DEVPIT_NODE_HOME: home },
        service: { autostart: false },
      });
      expect((await stat(app)).mode & 0o777).toBe(0o600);

      // Installed by hand meanwhile, there would be two.
      const other = cli(["service", "install"], env());
      expect(other.code).toBe(1);
      expect(other.err).toContain("choose it in the app");
      expect(await Bun.file(unit).exists()).toBe(false);

      expect(cli(["service", "from-app"], env()).code).toBe(0);
      expect(await readFile(unit, "utf8")).toBe(before);
      expect(await readFile(join(dir, "file"), "utf8")).toBe("disabled\n");
      expect(await Bun.file(app).exists()).toBe(false);
    });

    test("a service that does not stop stays, and the app does not take the node", async () => {
      expect(cli(["service", "install"], env()).code).toBe(0);
      const systemctl = await readFile(join(bin, "systemctl"), "utf8");
      await fakeBin(bin, "systemctl", `[ "$2" = stop ] && exit 1\n${systemctl}`);
      expect(cli(["service", "to-app"], env()).code).toBe(1);
      expect(await Bun.file(join(home, "app.json")).exists()).toBe(false);
      expect(
        await Bun.file(join(dir, "config", "systemd", "user", "devpit-node.service")).exists(),
      ).toBe(true);
    });

    test("a service whose node lives elsewhere stays", async () => {
      expect(cli(["service", "install"], env()).code).toBe(0);
      const r = cli(["service", "to-app"], { ...env(), DEVPIT_NODE_HOME: join(dir, "other") });
      expect(r.code).toBe(1);
      expect(r.err).toContain(home);
      expect(await Bun.file(join(dir, "other", "app.json")).exists()).toBe(false);
    });

    test("a service that cannot be put back is not left half installed", async () => {
      expect(cli(["service", "install"], env()).code).toBe(0);
      expect(cli(["service", "to-app"], env()).code).toBe(0);
      const systemctl = await readFile(join(bin, "systemctl"), "utf8");
      await fakeBin(bin, "systemctl", `[ "$2" = restart ] && exit 1\n${systemctl}`);
      expect(cli(["service", "from-app"], env()).code).toBe(1);
      expect(
        await Bun.file(join(dir, "config", "systemd", "user", "devpit-node.service")).exists(),
      ).toBe(false);
      expect(await Bun.file(join(home, "app.json")).exists()).toBe(true);
    });

    test("the app gives nothing back while its node runs", async () => {
      expect(cli(["service", "install"], env()).code).toBe(0);
      expect(cli(["service", "to-app"], env()).code).toBe(0);
      const node = await holdInstance(home);
      // Not `cli`: this process must answer on the node's socket meanwhile.
      const proc = Bun.spawn([process.execPath, main, "service", "from-app"], {
        env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env() },
        stderr: "pipe",
      });
      expect(await new Response(proc.stderr).text()).toContain("close it in the app first");
      expect(await proc.exited).toBe(1);
      if (typeof node === "object") await node.release();
    });

    test("installed with --no-autostart it starts now, and installing it again keeps the choice", async () => {
      for (const args of [["--no-autostart"], []]) {
        const r = cli(["service", "install", ...args], env());
        expect(r.code).toBe(0);
        expect(r.out).toContain("does not start by itself");
        expect(await asked()).toEqual([
          "--user daemon-reload",
          "--user disable devpit-node.service",
          "--user restart devpit-node.service",
        ]);
        await rm(join(dir, "calls"));
      }
    });

    test("a first install the system refused is not taken for a service that was turned off", async () => {
      const systemctl = await readFile(join(bin, "systemctl"), "utf8");
      await fakeBin(bin, "systemctl", "exit 1");
      expect(cli(["service", "install"], env()).code).toBe(1);
      await writeFile(join(bin, "systemctl"), systemctl);
      await writeFile(join(dir, "file"), "disabled");
      expect(cli(["service", "install"], env()).code).toBe(0);
      expect(await asked()).toContain("--user enable devpit-node.service");
    });

    test("service start, stop and restart leave the choice alone, and need a service", async () => {
      const none = cli(["service", "stop"], env());
      expect(none.code).toBe(1);
      expect(none.err).toContain("No service is installed");
      expect(cli(["config", "set", "autostart", "off"], env()).err).toContain("service install");
      expect(cli(["service", "install"], env()).code).toBe(0);
      await rm(join(dir, "calls"));
      for (const action of ["stop", "start", "restart"])
        expect(cli(["service", action], env()).code).toBe(0);
      expect(await asked()).toEqual(
        ["stop", "start", "restart"].map((action) => `--user ${action} devpit-node.service`),
      );
    });
  });

  test("a server's unit runs as its own account, and never as a name systemd would read otherwise", () => {
    const unit = systemdUnit(
      ["/opt/devpit-node/current/devpit-node", "run"],
      {},
      { user: "devpit-node" },
    );
    expect(unit).toContain("\nUser=devpit-node\n");
    expect(unit).toContain("\nNoNewPrivileges=yes\n");
    expect(unit).toContain("WantedBy=multi-user.target");
    for (const user of ["", "a b", "x\nExecStartPre=/bin/evil", "%u", "-x"])
      expect(() => systemdUnit(["/x"], {}, { user })).toThrow();
  });

  test("abuse case: what root runs as the node's account carries none of root's environment", () => {
    const env = { PATH: "/root/bin", GH_TOKEN: "secret", LANG: "pt_BR.UTF-8" };
    expect(accountEnv({ env } as unknown as CommandContext)).toEqual({
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "pt_BR.UTF-8",
    });
  });

  test("abuse case: --env dev never changes the home production is paired in", async () => {
    await pairedHome("wss://agents.devpit.app/node");
    const r = cli(["--env", "dev", "permissions", "ceiling", "full"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("is production's");
    expect(cli(["permissions", "show"]).out).toContain("ceiling  default");
  });

  test("a system-wide install without root is refused, and writes nothing", async () => {
    const calls = join(dir, "calls.log");
    for (const name of ["systemctl", "useradd"]) await fakeBin(bin, name, `echo "$@" >> ${calls}`);
    for (const args of [["--system"], ["--user", "someone"]]) {
      const r = cli(["service", "install", ...args], { DEVPIT_NODE_PLATFORM: "linux" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("sudo");
    }
    expect(await Bun.file(calls).exists()).toBe(false);
  });

  test("a step of the install that is stopped for taking too long says so, and what to do", async () => {
    const slow = await fakeBin(bin, "slow", "sleep 20");
    const said: string[] = [];
    const ctx = await createContext(
      { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
      () => {},
      (line) => said.push(line),
      "dev",
    );
    expect(await step(ctx, [slow], 200)).toBe(false);
    expect(said.join("\n")).toContain(
      "had not finished after 0.2 s. The disk may be busy or slow.",
    );
  });

  test("abuse case: a service value cannot add directives to the unit", async () => {
    await fakeBin(bin, "systemctl", "exit 0");
    const config = join(dir, "config");
    const unitPath = join(config, "systemd", "user", "devpit-node.service");
    const env = { XDG_CONFIG_HOME: config, DEVPIT_NODE_PLATFORM: "linux" };
    // A newline in PATH, and relative entries, are dropped from the unit.
    const path = `${bin}:/usr/bin:/bin:relative/bin:/x\nExecStartPre=/bin/sh -c evil`;
    expect(cli(["service", "install"], { ...env, PATH: path }).code).toBe(0);
    const unit = await readFile(unitPath, "utf8");
    expect(unit).not.toContain("ExecStartPre");
    expect(unit).toContain(`Environment="PATH=${bin}:/usr/bin:/bin"`);
    // A control character in a value the unit needs refuses the install.
    await rm(unitPath);
    const refused = cli(["service", "install"], {
      ...env,
      DEVPIT_NODE_HOME: `${home}\nExecStartPre=/bin/sh -c evil`,
    });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("control characters");
    expect(await Bun.file(unitPath).exists()).toBe(false);
  });

  test("service install on neither Linux nor macOS is refused without writing anything", async () => {
    const calls = join(dir, "calls.log");
    await fakeBin(bin, "systemctl", `echo "$@" >> ${calls}`);
    await fakeBin(bin, "launchctl", `echo "$@" >> ${calls}`);
    const env = { DEVPIT_NODE_PLATFORM: "freebsd", XDG_CONFIG_HOME: join(dir, "config") };
    for (const action of ["install", "uninstall"]) {
      const r = cli(["service", action], env);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Linux, macOS and Windows only");
    }
    expect(await Bun.file(calls).exists()).toBe(false);
    expect(await Bun.file(join(dir, "config")).exists()).toBe(false);
    expect(await Bun.file(join(dir, "Library")).exists()).toBe(false);
  });

  test("a $ stays single in Environment= and is doubled only in ExecStart=", () => {
    const unit = systemdUnit(["/opt/a$b/devpit-node", "run"], { DEVPIT_NODE_HOME: "/srv/a$b%c" });
    expect(unit).toContain('ExecStart="/opt/a$$b/devpit-node" "run"');
    expect(unit).toContain('Environment="DEVPIT_NODE_HOME=/srv/a$b%%c"');
  });

  test("service uninstall disables and removes the unit", async () => {
    await fakeBin(bin, "systemctl", "exit 0");
    const env = { XDG_CONFIG_HOME: join(dir, "config"), DEVPIT_NODE_PLATFORM: "linux" };
    cli(["service", "install"], env);
    expect(cli(["service", "uninstall"], env).code).toBe(0);
    expect(
      await Bun.file(join(dir, "config", "systemd", "user", "devpit-node.service")).exists(),
    ).toBe(false);
  });
});

describe("status", () => {
  test("status reports paired and connected from the node's state file", async () => {
    await pairedHome();
    await writeFile(
      join(home, "state.json"),
      JSON.stringify({
        pid: process.pid,
        startedAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:01.000Z",
        connection: "online",
        nodeId: "n1",
        sessions: 2,
        turns: 1,
        runtime: {
          memoryBytes: 64 * 2 ** 20,
          cpuPercent: 0.4,
          loopDelayMs: { p99: 2, max: 7.6 },
          sessionsByState: { starting: 0, busy: 1, idle: 0, waiting: 1 },
          queue: { operator: 0, agent: 2, schedule: 0, background: 1 },
          pressure: ["memory"],
        },
      }),
      { mode: 0o600 },
    );
    // A pid alone does not make a node running: it must answer on its socket.
    expect(cli(["status"]).out).toContain("Running:    no");
    const instance = await holdInstance(home);
    if (typeof instance === "string") throw new Error(`instance ${instance}`);
    try {
      const r = cli(["status"]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("Paired:     yes (node n1)");
      expect(r.out).toContain(`Running:    yes (pid ${process.pid}`);
      expect(r.out).toContain("Connected:  yes");
      expect(r.out).toContain("Sessions:   2 (1 busy, 1 waiting)");
      expect(r.out).toContain("Waiting:    2 agent, 1 background");
      expect(r.out).toContain("Node:       64 MB, 0.4% of a core, timers up to 8 ms late");
      expect(r.out).toContain("Short of:   memory: nothing new starts until some is free");
      expect(r.out).toMatch(/Disk: {7}0\.\d MB of its own, 0\.0 MB of its agents' conversations\n/);
      const report = JSON.parse(cli(["status", "--json"]).out);
      expect(report).toMatchObject({ running: true, runtime: { memoryBytes: 64 * 2 ** 20 } });
      // An update waits for this answer: what takes long to count is not in it.
      expect(report).not.toHaveProperty("disk");
    } finally {
      await instance.release();
    }
  });

  test("status says what the running node could not write down, though its files cannot", async () => {
    await pairedHome();
    await writeFile(
      join(home, "state.json"),
      JSON.stringify({
        pid: process.pid,
        startedAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:01.000Z",
        connection: "online",
        nodeId: "n1",
        sessions: 0,
        turns: 0,
      }),
      { mode: 0o600 },
    );
    const instance = await holdInstance(home);
    if (typeof instance === "string") throw new Error(`instance ${instance}`);
    try {
      // Not blocking: the socket is this very process's.
      const status = async (...args: string[]) => {
        const proc = Bun.spawn([process.execPath, main, "status", ...args], {
          env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
          stdout: "pipe",
        });
        return new Response(proc.stdout).text();
      };
      expect(await status()).not.toContain("Problem:");
      instance.tells(() => ["turns_not_recorded"]);
      expect(await status()).toContain("Problem:    the last turn could not be written to disk");
      expect(JSON.parse(await status("--json")).problems).toEqual(["turns_not_recorded"]);
      // Only what it knows is shown, whatever answers there.
      instance.tells(() => ["\u001b[31mother"]);
      expect(await status()).not.toContain("other");
    } finally {
      await instance.release();
    }
  });

  test("abuse case: a node whose socket another start took away does not hold the home", async () => {
    await mkdir(home, { recursive: true, mode: 0o700 });
    const path = join(home, "node.sock");
    const die = `require("net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`;
    await Bun.spawn([process.execPath, "-e", die]).exited;
    // This one found it dead and put its own there; another that had found it dead too then takes it away.
    const first = holdInstance(home);
    while (!(await instanceAlive(path))) await Bun.sleep(1);
    await rm(path);
    const other = createServer((socket) => socket.end()).listen(path);
    await once(other, "listening");
    const held = await first;
    expect(held).toBe("held");
    expect(await instanceAlive(path)).toBe(true);
    other.close();
  }, 20_000);

  test("status says starting while the socket answers but the state is a dead node's", async () => {
    await pairedHome();
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    await writeFile(
      join(home, "state.json"),
      JSON.stringify({
        pid: dead.pid,
        startedAt: "2026-12-11T00:00:00.000Z",
        updatedAt: "2026-12-11T00:00:01.000Z",
        connection: "online",
        nodeId: "n1",
        sessions: 0,
        turns: 0,
      }),
      { mode: 0o600 },
    );
    const instance = await holdInstance(home);
    if (typeof instance === "string") throw new Error(`instance ${instance}`);
    try {
      const out = cli(["status"]).out;
      expect(out).toContain("Running:    yes (starting)");
      expect(out).not.toContain("Connected:");
    } finally {
      await instance.release();
    }
  });

  test("a second run on the same home is refused while the first holds it", async () => {
    await pairedHome();
    const instance = await holdInstance(home);
    if (typeof instance === "string") throw new Error(`instance ${instance}`);
    try {
      const r = cli(["run"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("already running");
    } finally {
      await instance.release();
    }
  });

  test("status of an unpaired node says so and exits non-zero", () => {
    const r = cli(["status"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Paired:     no");
    expect(r.out).toContain("Running:    no");
  });
});

describe("doctor", () => {
  test("doctor exits non-zero when tmux or claude is missing and lists each check", async () => {
    const r = cli(["doctor"], { PATH: join(dir, "empty") });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+tmux/);
    expect(r.out).toMatch(/FAIL\s+claude /);
    expect(r.out).toMatch(/FAIL\s+claude login/);
    expect(r.out).toMatch(/warn\s+paired/);
    expect(r.out).toMatch(/ok\s+folders\s+your common folders/);
  });

  test("doctor exits non-zero when claude is installed but not logged in", async () => {
    await fakeBin(bin, "tmux", 'echo "tmux 3.4"');
    await fakeBin(
      bin,
      "claude",
      `[ "$1" = "--version" ] && echo "2.1.345 (Claude Code)" || echo '{"loggedIn":false}'`,
    );
    const r = cli(["doctor"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/ok\s+claude\s/);
    expect(r.out).toMatch(/FAIL\s+claude login/);
  });

  test("doctor gives the command that fixes each thing missing, and checks git, the service and the cloud", async () => {
    await pairedHome();
    const config = join(dir, "config");
    await mkdir(join(config, "systemd", "user"), { recursive: true });
    await writeFile(join(config, "systemd", "user", "devpit-node.service"), "[Unit]\n");
    await fakeBin(
      bin,
      "systemctl",
      "printf 'ActiveState=failed\\nUnitFileState=enabled\\nNRestarts=2\\n'",
    );
    cli(["folders", "only"]);
    const r = cli(["doctor"], {
      PATH: bin,
      XDG_CONFIG_HOME: config,
      DEVPIT_NODE_PLATFORM: "linux",
    });
    expect(r.code).toBe(1);
    for (const line of [
      /FAIL\s+tmux .*\n\s+fix: .*tmux/,
      /FAIL\s+git .*\n\s+fix: .*git/,
      /FAIL\s+claude .*\n\s+fix: curl/,
      /FAIL\s+claude login .*\n\s+fix: claude auth login/,
      /warn\s+folders .*\n\s+fix: devpit-node folders auto/,
      /FAIL\s+service\s+devpit-node.service failed, restarted 2 times\n\s+fix: systemctl --user restart/,
      /FAIL\s+cloud\s+http:\/\/127.0.0.1:9: cannot connect\n\s+fix: /,
      /version\s+\d+\.\d+\.\d+ \(prod, /,
    ])
      expect(r.out).toMatch(line);
    expect(r.out).not.toContain("t".repeat(43));
  });

  test("doctor passes with tmux and a logged-in claude", async () => {
    await fakeBin(bin, "tmux", 'echo "tmux 3.4"');
    await fakeBin(
      bin,
      "claude",
      `[ "$1" = "--version" ] && echo "2.1.345 (Claude Code)" || echo '{"loggedIn":true,"email":"a@b.c"}'`,
    );
    const r = cli(["doctor"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/ok\s+claude login\s+logged in/);
    expect(r.out).not.toContain("a@b.c");
  });
});

describe("environments", () => {
  test("prod and dev keep their state apart, by flag or variable", async () => {
    const own = { DEVPIT_NODE_HOME: "" };
    const homeOf = (args: string[], env = {}) =>
      /Home:\s+(.*)/.exec(cli([...args, "status"], { ...own, ...env }).out)?.[1];
    expect(homeOf([])).toBe(join(dir, ".devpit-node"));
    expect(homeOf(["--env", "dev"])).toBe(join(dir, ".devpit-node-dev"));
    expect(homeOf(["--env=dev"])).toBe(join(dir, ".devpit-node-dev"));
    expect(homeOf([], { DEVPIT_AGENTS_ENV: "dev" })).toBe(join(dir, ".devpit-node-dev"));
    expect(homeOf(["--env", "prod"], { DEVPIT_AGENTS_ENV: "dev" })).toBe(join(dir, ".devpit-node"));
    expect(cli(["status", "--env", "dev"], own).out).toContain("Env:        dev");
    const work = join(dir, "work");
    await Bun.write(join(work, "README"), "x");
    expect(cli(["--env", "dev", "folders", "add", work], own).code).toBe(0);
    expect(cli(["--env", "dev", "folders", "list"], own).out).toContain(work);
    expect(cli(["folders", "list"], own).out).not.toContain(work);
  });

  test("an unknown environment is refused, wherever it is named", () => {
    for (const r of [
      cli(["--env", "staging", "status"]),
      cli(["status", "--env", "staging"]),
      cli(["status"], { DEVPIT_AGENTS_ENV: "staging" }),
      cli(["--env"]),
    ]) {
      expect(r.code).not.toBe(0);
      expect(r.out).not.toContain("Home:");
    }
  });

  test("a server's own --env NAME=VALUE in `mcp allow` is not the environment", () => {
    expect(takeEnvFlag(["mcp", "allow", "--env", "A=1", "--", "npx", "--env", "dev"])).toEqual({
      argv: ["mcp", "allow", "--env", "A=1", "--", "npx", "--env", "dev"],
    });
    expect(takeEnvFlag(["--env", "dev", "mcp", "allow", "--env", "A=1"])).toEqual({
      argv: ["mcp", "allow", "--env", "A=1"],
      env: "dev",
    });
  });

  test("production is the default cloud; dev's local one must be named", () => {
    expect(resolveCloud(undefined, {}, {})).toEqual({
      ws: "wss://agents.devpit.app/node",
      http: "https://agents.devpit.app",
    });
    expect(resolveCloud(undefined, {}, {}, "dev")).toMatchObject({ implicit: true });
    expect(resolveCloud("http://127.0.0.1:8787", {}, {}, "dev").ws).toBe(
      "ws://127.0.0.1:8787/node",
    );
    expect(() => resolveCloud("ws://192.168.0.10:8787", {}, {}, "dev")).toThrow("unencrypted");
  });
});

describe("folders", () => {
  test("with no list common folders open; a list made is kept from one to the other", async () => {
    const work = join(dir, "work");
    await Bun.write(join(work, "README"), "x");
    expect(cli(["folders"]).out).toContain("any common folder of your home");
    expect(cli(["doctor"]).out).toMatch(/ok\s+folders\s+your common folders/);
    expect(cli(["folders", "add", work]).out).toContain("folders only");
    const taken = cli(["folders", "remove", work]);
    expect(taken.code).toBe(1);
    expect(taken.err).toContain("still open");
    expect(cli(["folders", "add", work]).code).toBe(0);
    expect(cli(["folders", "only"]).out).toContain(work);
    expect(cli(["folders", "list"]).out.trim()).toBe(work);
    expect(cli(["config", "set", "folders.automatic", "allow"]).code).toBe(0);
    expect(cli(["folders", "list"]).out).toContain("any common folder of your home");
    expect(cli(["folders", "only"]).out).toContain(work);
  }, 20_000);

  test("folders add, list and remove", async () => {
    const work = join(dir, "work");
    await Bun.write(join(work, "README"), "x");
    expect(cli(["folders", "only"]).out).toContain("no session can open");
    expect(cli(["folders", "add", work]).code).toBe(0);
    expect(cli(["folders", "list"]).out.trim()).toBe(work);
    expect(cli(["folders", "add", "/"]).code).toBe(1);
    expect(cli(["folders", "remove", work]).code).toBe(0);
    await Bun.write(join(dir, ".ssh", "config"), "");
    expect(cli(["folders", "add", work]).err).toBe("");
    expect(cli(["folders", "add", join(dir, ".ssh")]).err).toContain("keep keys or logins");
    const set = cli(["config", "set", "folders.add", join(dir, ".ssh")]);
    expect(set).toMatchObject({ code: 0, err: expect.stringContaining("keep keys or logins") });
  });

  test("folders suggest lists those used in the CLIs; the web gets the others' paths only once allowed", async () => {
    const [work, diary] = [join(dir, "work"), join(dir, "diary")];
    for (const [i, cwd] of [work, diary].entries()) {
      await mkdir(cwd);
      const session = `${JSON.stringify({ type: "user", cwd, message: { content: "the words" } })}\n`;
      await Bun.write(join(dir, ".claude", "projects", `-${i}`, "s.jsonl"), session);
    }
    const meta = { type: "session_meta", payload: { cwd: work } };
    const day = join(dir, ".codex", "sessions", "2026", "12", "01");
    await Bun.write(join(day, "rollout-1.jsonl"), JSON.stringify(meta));
    expect(cli(["folders", "add", work]).code).toBe(0);
    expect(cli(["folders", "only"]).code).toBe(0);
    const [open, outside = ""] = cli(["folders", "suggest"]).out.split("Outside");
    expect(open).toContain(`${work}  (Claude Code, Codex, `);
    expect(open).not.toContain(diary);
    expect(outside).toContain(diary);
    expect(outside).toContain("told how many these are, not which");
    expect(outside).not.toContain("the words");
    // What a session prints goes to the web.
    const inside = { DEVPIT_SESSION_ID: "s1" };
    const said = cli(["folders", "suggest"], inside).out;
    expect(said).toContain("And 1 outside");
    expect(said).not.toContain(diary);
    expect(cli(["folders", "suggest", "allow"], inside).code).toBe(1);
    expect(cli(["config", "set", "folders.suggest-outside", "allow"], inside).code).toBe(1);
    expect(cli(["config", "show", "--json"]).out).toContain('"folders.suggest-outside": false');
    expect(cli(["folders", "suggest", "allow"]).out).toContain("told the paths");
    expect(cli(["folders", "suggest"]).out).toContain("The web is told these paths");
    expect(cli(["folders", "suggest", "deny"], inside).out).toContain("never which");
    expect(cli(["folders", "suggest", "maybe"]).code).toBe(2);
    expect(cli(["folders", "suggest", "allow", "/work"]).code).toBe(2);
    // It opened nothing.
    expect(cli(["folders", "list"]).out.trim()).toBe(work);
  }, 20_000);
});

describe("approvals", () => {
  const key = (id: string) => ({ id, publicKey: id.padEnd(43, "A") });
  const keys = (value: object) =>
    writeFile(join(home, "approval-keys.json"), JSON.stringify(value), { mode: 0o600 });

  test("shows the key trusted, and takes another only once the operator says so", async () => {
    await pairedHome();
    expect(cli(["approvals"]).out).toContain("No approval key yet");
    await keys({ nodeId: "n1", keys: [key("k1")] });
    expect(cli(["approvals", "show"]).out).toBe(`Trusted: k1 ${key("k1").publicKey}\n`);
    expect(cli(["approvals", "trust-key", key("k1").publicKey]).code).toBe(1);
    await keys({ nodeId: "n1", keys: [key("k1")], offered: [key("k1"), key("k2")] });
    const shown = cli(["approvals"]).out;
    expect(shown).toContain(`Refused: k2 ${key("k2").publicKey}\n`);
    expect(shown).toContain(`approvals trust-key ${key("k2").publicKey}\n`);
    // Only the key the operator saw: one that came since is not it.
    expect(cli(["approvals", "trust-key", key("k3").publicKey])).toMatchObject({
      code: 1,
      out: "",
    });
    expect(cli(["approvals", "trust-key", key("k2").publicKey]).out).toContain(
      "Trusted from now on: k1",
    );
    await keys({ nodeId: "n1", keys: [key("k1")], offered: [key("k2")] });
    expect(cli(["approvals", "trust-key", key("k2").publicKey]).out).toContain(
      "Trusted from now on: k2",
    );
    expect(cli(["approvals"]).out).toBe(`Trusted: k2 ${key("k2").publicKey}\n`);
    expect((await stat(join(home, "approval-keys.json"))).mode & 0o777).toBe(0o600);
  });

  test("another pairing's keys are not this one's, and anything else is refused", async () => {
    await pairedHome();
    await keys({ nodeId: "n0", keys: [key("k1")], offered: [key("k2")] });
    expect(cli(["approvals"]).out).toContain("No approval key yet");
    expect(cli(["approvals", "trust-key", key("k2").publicKey]).code).toBe(1);
    expect(cli(["approvals", "trust-key"]).code).toBe(2);
    expect(cli(["approvals", "forget"]).code).toBe(2);
  });
});

describe("permissions", () => {
  test("default and ceiling start at default, are set by the operator and kept 0600", async () => {
    expect(cli(["permissions"]).out).toMatch(
      /default\s+default \(acceptEdits\)\n.*ceiling\s+default/s,
    );
    expect(cli(["permissions", "ceiling", "full"]).code).toBe(0);
    expect(cli(["permissions", "default", "auto"]).code).toBe(0);
    expect(cli(["permissions", "show"]).out).toMatch(
      /default\s+auto \(auto\)\n.*ceiling\s+full \(bypassPermissions\)/s,
    );
    expect((await stat(join(home, "permissions.json"))).mode & 0o777).toBe(0o600);
  });

  test("abuse case: an unknown level or a default above the ceiling is refused", () => {
    expect(cli(["permissions", "ceiling", "bypassPermissions"]).code).toBe(2);
    expect(cli(["permissions", "default", "root"]).code).toBe(2);
    expect(cli(["permissions", "admin", "full"]).code).toBe(2);
    const above = cli(["permissions", "default", "full"]);
    expect(above.code).toBe(1);
    expect(above.err).toContain("ceiling");
    expect(cli(["permissions"]).out).toMatch(/default\s+default/);
  });
});

describe("run", () => {
  test("run connects with the stored credentials and stops on SIGTERM", async () => {
    const cloud = new FakeCloud();
    try {
      await pairedHome(cloud.url);
      await fakeBin(bin, "tmux", 'echo "tmux 3.4"');
      const proc = Bun.spawn([process.execPath, main, "run"], {
        env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
        stderr: "pipe",
      });
      await cloud.waitFor("settings.state", () => true, 10_000);
      expect(cloud.authorizations).toEqual([`Bearer ${"t".repeat(43)}`]);
      await until(() => cli(["status"]).out.includes("Connected:  yes"), 5000, 100);
      proc.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
      const log = await new Response(proc.stderr).text();
      expect(log).toContain("connected");
      expect(log).not.toContain("t".repeat(43));
    } finally {
      cloud.stop();
    }
  });

  test("the cloud is told the node's own choices and checks, and again when one changes", async () => {
    const cloud = new FakeCloud();
    await pairedHome(cloud.url);
    await fakeBin(bin, "tmux", 'echo "tmux 3.4"');
    const proc = Bun.spawn([process.execPath, main, "run"], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stderr: "pipe",
    });
    let log = "";
    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr) log += decoder.decode(chunk);
    })();
    try {
      const first = await cloud.waitFor(
        "settings.state",
        (m) => m.settings.checks !== undefined,
        15_000,
      );
      expect(first.settings).toMatchObject({
        permissions: { default: "default", ceiling: "default" },
        assistantAnswers: false,
        assistantLevel: "deny",
        terminalInput: false,
      });
      const ids = first.settings.checks?.map((c) => c.id) ?? [];
      for (const id of ["git", "service"]) expect(ids).toContain(id);
      // The cloud keeps the agents' memory: nothing of it is the computer's to check.
      expect(ids).not.toContain("memory");
      expect(cli(["permissions", "ceiling", "auto"]).code).toBe(0);
      expect(cli(["permissions", "assistant-answers", "chat"]).code).toBe(0);
      await cloud.waitFor(
        "settings.state",
        (m) => m.settings.permissions?.ceiling === "auto" && m.settings.assistantLevel === "chat",
        10_000,
      );
      // And this computer's own log keeps every choice, sent or not.
      expect(
        cli(["config", "set", "mcp.origins.add", "https://mcp.example.com/?k=SECRET"]).code,
      ).toBe(0);
      await until(() => log.includes("https://mcp.example.com"), 10_000);
      expect(log).toMatch(/a choice of this node changed choice="permissions.ceiling".*auto/);
      expect(log).not.toContain("SECRET");
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      cloud.stop();
    }
  }, 40_000);

  test("as a service it waits to be paired, then connects, and ends when the pairing changes", async () => {
    const cloud = new FakeCloud();
    const proc = Bun.spawn([process.execPath, main, "run", "--service"], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stderr: "pipe",
    });
    try {
      await fakeBin(bin, "tmux", 'echo "tmux 3.4"');
      await Bun.sleep(1000);
      expect(proc.exitCode).toBeNull();
      await pairedHome(cloud.url);
      await cloud.waitFor("settings.state", () => true, 10_000);
      const file = join(home, "credentials.json");
      const again = { ...JSON.parse(await readFile(file, "utf8")), token: "u".repeat(43) };
      await writeFile(file, JSON.stringify(again), { mode: 0o600 });
      // systemd starts it again, with the new pairing.
      expect(await proc.exited).toBe(0);
      const log = await new Response(proc.stderr).text();
      expect(log).toContain("not paired yet");
      expect(log).toContain("the pairing changed");
      expect(log).not.toMatch(/t{43}|u{43}/);
    } finally {
      proc.kill("SIGKILL");
      cloud.stop();
    }
  }, 20_000);

  test("a service waiting to be paired stops on SIGTERM", async () => {
    const proc = Bun.spawn([process.execPath, main, "run", "--service"], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stderr: "pipe",
    });
    let said = "";
    for await (const part of proc.stderr) {
      said += new TextDecoder().decode(part);
      if (said.includes("not paired yet")) break;
    }
    proc.kill("SIGTERM");
    expect(await proc.exited).toBe(0);
  });

  test("run refuses when not paired", () => {
    const r = cli(["run"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not paired");
  });

  test("abuse case: run never sends the token to a cloud other than the paired one", async () => {
    const other = new FakeCloud();
    try {
      await pairedHome("ws://127.0.0.1:9/node");
      const r = cli(["run"], { DEVPIT_NODE_CLOUD: other.url });
      expect(r.code).toBe(1);
      expect(r.err).toContain("paired with ws://127.0.0.1:9/node");
      expect(other.authorizations).toEqual([]);
      expect(cli(["run", "--cloud", other.url]).code).toBe(1);
      expect(other.authorizations).toEqual([]);
    } finally {
      other.stop();
    }
  });
});

describe("secrets", () => {
  test("secrets set reads the value from stdin and list shows only names", async () => {
    const set = Bun.spawnSync([process.execPath, main, "secrets", "set", "GITHUB_TOKEN"], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
      stdin: new TextEncoder().encode("ghp_SECRET_VALUE\n"),
    });
    expect(set.exitCode).toBe(0);
    expect(set.stdout.toString() + set.stderr.toString()).not.toContain("ghp_SECRET_VALUE");
    const list = cli(["secrets", "list"]);
    expect(list.out.trim()).toBe("GITHUB_TOKEN");
    expect(list.out).not.toContain("ghp_SECRET_VALUE");
    expect((await Bun.file(join(home, "secrets.json")).json()).GITHUB_TOKEN).toEqual({
      value: "ghp_SECRET_VALUE",
      origins: [],
    });
    expect(cli(["secrets", "rm", "GITHUB_TOKEN"]).code).toBe(0);
    expect(cli(["secrets", "list"]).out.trim()).toBe("");
  });
});

describe("secrets origins", () => {
  test("secrets set --for and secrets allow bind a secret to http origins", async () => {
    const set = Bun.spawnSync(
      [process.execPath, main, "secrets", "set", "GH", "--for", "https://api.github.com/some/path"],
      {
        env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
        stdin: new TextEncoder().encode("v\n"),
      },
    );
    expect(set.exitCode).toBe(0);
    expect(cli(["secrets", "allow", "GH", "http://127.0.0.1:7000"]).code).toBe(0);
    expect(cli(["secrets", "list"]).out.trim()).toBe(
      "GH  (http: https://api.github.com, http://127.0.0.1:7000)",
    );
    expect(cli(["secrets", "allow", "NOPE", "https://a.example"]).code).toBe(1);
    expect(cli(["secrets", "allow", "GH", "ftp://a.example"]).code).toBe(1);
  });
});

describe("terminal", () => {
  test("typing in the live terminal is off until the operator allows it", () => {
    expect(cli(["terminal", "input"]).out).toContain("may watch, but not type");
    expect(cli(["terminal", "input", "allow"]).out).toContain("may type");
    expect(cli(["terminal", "input"]).out).toContain("may type");
    expect(cli(["terminal", "input", "deny"]).out).toContain("may watch, but not type");
    expect(cli(["terminal", "input", "maybe"]).code).toBe(2);
    expect(cli(["terminal"]).code).toBe(2);
  });
});

describe("diagnose", () => {
  test("the log is closer for the minutes asked, and the usual one again when told", () => {
    expect(cli(["diagnose"]).out).toContain("The log is the usual one");
    expect(cli(["diagnose", "on"]).out).toContain("closer for 30 more minutes");
    expect(cli(["diagnose", "on", "1"]).out).toContain("closer for 1 more minute,");
    expect(cli(["diagnose"]).out).toContain("closer for 1 more minute,");
    expect(cli(["diagnose", "off"]).out).toContain("The log is the usual one");
    for (const args of [
      ["on", "0"],
      ["on", "1441"],
      ["on", "1e3"],
      ["on", "-5"],
      ["off", "5"],
      ["maybe"],
    ])
      expect({ args, code: cli(["diagnose", ...args]).code }).toEqual({ args, code: 2 });
    expect(cli(["diagnose"]).out).toContain("The log is the usual one");
  });

  test("a running node takes it up and goes back by itself, with no restart", async () => {
    const node = Bun.spawn([process.execPath, main, "run", "--service"], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stdout: "ignore",
      stderr: "pipe",
    });
    let log = "";
    const reading = (async () => {
      for await (const part of node.stderr) log += Buffer.from(part).toString();
    })();
    const logs = async (text: string) => {
      for (let i = 0; i < 100 && !log.includes(text); i++) await Bun.sleep(100);
      expect(log).toContain(text);
    };
    try {
      await logs("not paired yet");
      const diagnosis = new Diagnosis(join(home, "diagnosis.json"));
      await diagnosis.start(0.05);
      await logs("the log is closer for a while");
      await logs("the log is the usual one again");
      expect(await diagnosis.until()).toBeUndefined();
      // One that says it goes on for longer than the command lets it counts for nothing.
      const far = new Date(Date.now() + 7 * 24 * 3600_000).toISOString();
      await Bun.write(join(home, "diagnosis.json"), JSON.stringify({ until: far }));
      expect(await diagnosis.until()).toBeUndefined();
    } finally {
      node.kill();
      await node.exited;
      await reading;
    }
  }, 30_000);
});

describe("mcp", () => {
  test("mcp cli-servers is off until the operator allows it; relative commands are refused", () => {
    expect(cli(["mcp", "cli-servers"]).out).toContain("may not load");
    const allowed = cli(["mcp", "cli-servers", "allow"]).out;
    expect(allowed).toContain("may load");
    expect(allowed).toContain("approve on the web by their exact names");
    expect(cli(["mcp", "list"]).out).toContain("may load the CLI's own MCP servers");
    expect(cli(["mcp", "cli-servers", "deny"]).out).toContain("may not load");
    expect(cli(["mcp", "cli-servers", "maybe"]).code).toBe(2);
    const relative = cli(["mcp", "allow", "--", "./server"]);
    expect(relative.code).toBe(1);
    expect(relative.err).toContain("absolute path");
  });

  test("mcp allow-origin and remove-origin keep http MCP origins on the node", () => {
    expect(cli(["mcp", "allow-origin", "http://127.0.0.1:8080/mcp"]).out).toContain(
      "Allowed: http://127.0.0.1:8080",
    );
    expect(cli(["mcp", "list"]).out).toContain("http origin: http://127.0.0.1:8080");
    expect(cli(["mcp", "allow-origin", "ftp://host"]).code).toBe(1);
    expect(cli(["mcp", "allow-origin"]).code).toBe(2);
    expect(cli(["mcp", "remove-origin", "http://127.0.0.1:8080"]).code).toBe(0);
    expect(cli(["mcp", "remove-origin", "http://127.0.0.1:8080"]).code).toBe(1);
    expect(cli(["mcp", "list"]).out).not.toContain("http origin");
  });

  test("mcp allow, list and remove keep exact stdio command lines on the node", async () => {
    expect(cli(["mcp", "list"]).out).toContain("No stdio MCP commands");
    expect(cli(["mcp", "allow", "--", "npx", "-y", "@scope/server", "--root", "/a b"]).code).toBe(
      0,
    );
    expect(cli(["mcp", "list"]).out.trim()).toBe("-- npx -y @scope/server --root '/a b'");
    expect((await stat(join(home, "mcp-commands.json"))).mode & 0o777).toBe(0o600);
    expect(cli(["mcp", "remove", "--", "npx", "-y", "@scope/server"]).code).toBe(1);
    expect(cli(["mcp", "remove", "--", "npx", "-y", "@scope/server", "--root", "/a b"]).code).toBe(
      0,
    );
    expect(cli(["mcp", "allow"]).code).toBe(2);
    expect(cli(["mcp", "allow", "--env", "TOKEN=${secret:GH}", "--", "gh-mcp"]).code).toBe(0);
    expect(cli(["mcp", "list"]).out.trim()).toBe("--env 'TOKEN=${secret:GH}' -- gh-mcp");
  });
});

describe("settings sources", () => {
  test("all by default; user keeps the folder's settings out; anything else is refused", async () => {
    expect(cli(["settings", "sources"]).out).toContain("folder's project and local settings");
    const user = cli(["settings", "sources", "user"]);
    expect(user.code).toBe(0);
    expect(user.out).toContain("only the CLI's user settings");
    expect((await stat(join(home, "sources.json"))).mode & 0o777).toBe(0o600);
    expect(cli(["settings", "sources"]).out).toContain("only the CLI's user settings");
    expect(cli(["settings", "sources", "all"]).out).toContain("folder's project and local");
    expect(cli(["settings", "sources", "project"]).code).toBe(2);
    expect(cli(["settings", "other"]).code).toBe(2);
  });
});

describe("the level guard hook", () => {
  const hook = (level: string, folder: string, body: unknown) => {
    const proc = Bun.spawnSync([process.execPath, main, "hook", "PreToolUse", level, folder], {
      env: { HOME: dir, DEVPIT_NODE_HOME: home, PATH: "/usr/bin:/bin" },
      stdin: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    });
    const out = proc.stdout.toString().trim();
    return { code: proc.exitCode, decision: out ? JSON.parse(out).hookSpecificOutput : undefined };
  };

  test("tells the node what it asked about, and nothing of one it let through", async () => {
    const told: unknown[] = [];
    const socket = join(dir, "hooks.sock");
    const node = Bun.serve({
      unix: socket,
      async fetch(req) {
        told.push([new URL(req.url).pathname, await req.json()]);
        return new Response(null, { status: 204 });
      },
    });
    try {
      for (const command of ["echo a", "curl https://example.com/my-secret"]) {
        const proc = Bun.spawn([process.execPath, main, "hook", "PreToolUse", "ask", dir], {
          env: {
            HOME: dir,
            PATH: "/usr/bin:/bin",
            DEVPIT_NODE_SOCKET: socket,
            DEVPIT_SESSION_ID: "s1",
            DEVPIT_SESSION_TOKEN: "t",
          },
          stdin: Buffer.from(
            JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir }),
          ),
        });
        expect(await proc.exited).toBe(0);
      }
      const barred = { tool: "Bash", decision: "ask", rule: "command" };
      expect(told).toEqual([["/hooks/s1/PreToolUse", barred]]);
    } finally {
      node.stop(true);
    }
  });

  test("answers Claude Code's PreToolUse: asks outside the folder, stays silent inside", async () => {
    const folder = join(dir, "repo");
    await mkdir(folder, { recursive: true });
    const inside = hook("default", folder, {
      tool_name: "Bash",
      tool_input: { command: "ls" },
      cwd: folder,
    });
    expect(inside).toEqual({ code: 0, decision: undefined });
    const outside = hook("default", folder, {
      tool_name: "Read",
      tool_input: { file_path: join(dir, ".ssh", "id_ed25519") },
      cwd: folder,
    });
    expect(outside.code).toBe(0);
    expect(outside.decision).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
    });
    // Unreadable input asks rather than lets the call through.
    expect(hook("default", folder, "{").decision?.permissionDecision).toBe("ask");
  });
});

describe("permissions assistant-answers", () => {
  test("deny by default; allow and deny set the node's consent at 0600; anything else is refused", async () => {
    expect(cli(["permissions", "assistant-answers"]).out).toContain("Only you answer");
    expect(cli(["permissions"]).out).toContain("assistant-answers  deny");
    const allow = cli(["permissions", "assistant-answers", "allow"]);
    expect(allow.code).toBe(0);
    expect(allow.out).toContain("yes only to commands that read files in the session's folder");
    expect(allow.out).toContain("Everything else still comes to you");
    expect((await stat(join(home, "assistant-answers.json"))).mode & 0o777).toBe(0o600);
    expect(cli(["permissions"]).out).toContain("assistant-answers  reads");
    const chat = cli(["permissions", "assistant-answers", "chat"]).out;
    expect(chat).toContain("It takes devpit Agents' word that you said yes");
    expect(chat).toMatch(/Pushes, .*root.* still come to you/);
    expect(cli(["permissions"]).out).toContain("assistant-answers  chat");
    expect(cli(["permissions", "assistant-answers", "deny"]).out).toContain("Only you answer");
    expect(cli(["permissions", "assistant-answers", "always"]).code).toBe(2);
    expect(cli(["permissions", "assistant-answers", "allow", "x"]).code).toBe(2);
  });
});
