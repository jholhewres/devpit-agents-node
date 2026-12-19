import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeToCloud } from "@devpit/protocol";
import { eventually } from "../../../../packages/core/test/fake-cloud.ts";
import pkg from "../../package.json" with { type: "json" };
import { RELEASE, ROLLOUT } from "../../src/signature.ts";
import { fakeClaudeE2e } from "../fake-claude-e2e.ts";
import { newKey, sign } from "../sign.ts";

/**
 * A clean Ubuntu server, from the installer to an update that fails: install,
 * pair, open a session, kill the node, lose the cloud, update, roll back and
 * reboot. Then a desktop's own account, where the node updates itself. systemd, tmux and the installer are real; Claude Code and the cloud
 * are faked. Opt-in (`DEVPIT_TEST_DOCKER=1`), on at most 2 CPUs and 2 GB.
 * With `DEVPIT_TEST_FROM`, a folder with the files of a published release, it
 * installs that one and updates it to this version.
 */
const enabled = process.env.DEVPIT_TEST_DOCKER === "1";
const from = process.env.DEVPIT_TEST_FROM;
/** A folder with the published files of this version, to try those and not a build of the code here. */
const published = process.env.DEVPIT_TEST_RELEASE;
const first = from ? readFileSync(join(from, "VERSION"), "utf8").trim() : pkg.version;
const next = from ? pkg.version : "99.0.0";
const root = new URL("../../../../", import.meta.url).pathname;
const target = `linux-${process.arch === "arm64" ? "arm64" : "x64"}`;
const IMAGE = "devpit-node-test-server";
const name = `devpit-node-test-${process.pid}`;
const AS = "sudo -iu devpit-node";

let dir: string;
let key: string;
/** Only the project's key signs what a published node takes: the rest is then a build of one's own. */
const own = published ? " --unsigned" : "";

function local(cmd: string[], cwd = root) {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const out = proc.stdout.toString() + proc.stderr.toString();
  if (proc.exitCode !== 0) throw new Error(`${cmd.slice(0, 4).join(" ")}: ${out}`);
  return out;
}

/** A shell line in the container, as root. */
async function sh(line: string) {
  const proc = Bun.spawn(["docker", "exec", name, "bash", "-c", line], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function cloud(): Promise<{ open: number; received: NodeToCloud[] }> {
  const { out } = await sh("curl -s http://127.0.0.1:8788/");
  return out ? JSON.parse(out) : { open: 0, received: [] };
}

async function send(message: Record<string, unknown>) {
  const { out } = await sh(
    `curl -s http://127.0.0.1:8788/ --data-binary @- <<'JSON'\n${JSON.stringify({ v: 1, ...message })}\nJSON`,
  );
  expect(JSON.parse(out)).toEqual({ ok: true });
}

/** How many times the session came to its prompt. */
const idle = async () =>
  (await cloud()).received.filter(
    (m) => m.type === "session.state" && m.sessionId === "s1" && m.state === "idle",
  ).length;
const hellos = async () => (await cloud()).received.filter((m) => m.type === "hello");
const pid = async () => (await sh("systemctl show devpit-node -p MainPID --value")).out.trim();
const tmuxPid = async () => (await sh("pgrep -u devpit-node -x 'tmux: server'")).out.trim();
const startCloud = () => sh("systemd-run --quiet --unit cloud-stub /usr/local/bin/cloud-stub");

beforeAll(async () => {
  if (!enabled) return;
  dir = await mkdtemp(join(tmpdir(), "devpit-node-docker-"));
  const keyDir = await mkdtemp(join(tmpdir(), "devpit-node-docker-key-"));
  const made = await newKey(keyDir);
  key = made.file;
  const release = (out: string, version: string[] = []) =>
    local([
      process.execPath,
      "apps/daemon/scripts/release.ts",
      "--targets",
      target,
      "--out",
      join(dir, out),
      "--sign",
      key,
      "--keys",
      made.key,
      ...version,
    ]);
  // Of this version, what was published when it is given.
  const mine = (out: string) =>
    published ? void local(["cp", "-rL", published, join(dir, out)]) : void release(out);
  if (from) {
    local(["cp", "-rL", from, join(dir, "first")]);
    mine("next");
  } else {
    mine("first");
    release("next", ["--version", next]);
  }
  // A release that installs and says its version, but whose node does not stay up.
  await mkdir(join(dir, "broken"));
  const broken = `#!/bin/sh\n[ "$1" = --version ] && echo 99.0.1 && exit 0\nexit 1\n`;
  await writeFile(join(dir, "broken", `devpit-node-${target}`), broken);
  await writeFile(join(dir, "broken", "VERSION"), "99.0.1\n");
  const signed = async (folder: string) => {
    const sums = local(["sh", "-c", "sha256sum VERSION devpit-node-*"], join(dir, folder));
    await writeFile(join(dir, folder, "SHA256SUMS"), sums);
    await writeFile(join(dir, folder, "SHA256SUMS.sig"), sign(key, RELEASE, sums));
  };
  await signed("broken");
  // One that stays up and never connects.
  await mkdir(join(dir, "deaf"));
  await writeFile(
    join(dir, "deaf", `devpit-node-${target}`),
    `#!/bin/sh\n[ "$1" = --version ] && echo 99.0.3 && exit 0\ncase "$*" in *run*) exec sleep infinity ;; esac\nexit 1\n`,
  );
  await writeFile(join(dir, "deaf", "VERSION"), "99.0.3\n");
  await signed("deaf");
  // A release whose binary is not the one its checksums name.
  local(["cp", "-r", "broken", "tampered"], dir);
  await writeFile(join(dir, "tampered", "VERSION"), "99.0.2\n");
  await writeFile(join(dir, "tampered", `devpit-node-${target}`), `${broken}# changed\n`);
  // The stand-ins, compiled: the server has no bun.
  const compile = (from: string, to: string) =>
    local([process.execPath, "build", "--compile", from, "--outfile", join(dir, to)]);
  compile(join(root, "apps/daemon/test/docker/cloud-stub.ts"), "cloud-stub");
  const script = await fakeClaudeE2e(join(dir, "fake"));
  const source = (await Bun.file(script).text()).replace(/^#!.*\n/, "");
  await writeFile(join(dir, "claude.ts"), source);
  compile(join(dir, "claude.ts"), "claude");
  await chmod(dir, 0o755);

  local(["docker", "build", "-q", "-t", IMAGE, "apps/daemon/test/docker"]);
  // systemd needs its cgroup writable; no other privilege, and nothing of the host's.
  local([
    ...["docker", "run", "-d", "--name", name, "--cpus", "2", "--memory", "2g"],
    ...["--cgroupns", "private", "--security-opt", "writable-cgroups=true"],
    ...["--cap-add", "SYS_ADMIN", "--security-opt", "apparmor=unconfined"],
    ...["--tmpfs", "/run", "--tmpfs", "/run/lock", "-v", `${dir}:/releases:ro`, IMAGE],
  ]);
  await eventually(async () => (await sh("systemctl is-system-running")).out !== "", 30_000, 500);
}, 600_000);

afterAll(async () => {
  if (!enabled) return;
  Bun.spawnSync(["docker", "rm", "-f", name]);
  await rm(dir, { recursive: true, force: true });
  await rm(join(key, ".."), { recursive: true, force: true });
});

describe.if(enabled)("a clean Ubuntu server", () => {
  test("the installer brings what is missing and the service waits, under its own account", async () => {
    // As its one-line command runs it; a release before 0.3.7 has node.sh alone.
    const installer = from
      ? "sh /releases/first/node.sh"
      : "cat /releases/first/install.sh | sh -s --";
    const r = await sh(`cd / && ${installer} --from /releases/first`);
    expect(r.out + r.err).toContain("running as devpit-node");
    expect(r.code).toBe(0);
    expect((await sh("command -v tmux git")).code).toBe(0);
    const status = await sh("devpit-node service status");
    expect(status.out).toContain("devpit-node.service (system, as devpit-node)");
    expect(status.out).toContain("At boot:    yes");
    expect(
      (await sh("ps -o user= -p $(systemctl show devpit-node -p MainPID --value)")).out,
    ).toMatch(/^devpit/);
    await eventually(
      async () => (await sh("journalctl -u devpit-node")).out.includes("not paired yet"),
      10_000,
    );
    // Root has no node of its own: it is told which account does.
    const asRoot = await sh("devpit-node pair");
    expect(asRoot.code).toBe(1);
    expect(asRoot.err).toContain("sudo -iu devpit-node devpit-node pair");
    // Nor does it make one where no service says so.
    for (const command of ["run", "pair"]) {
      const r = await sh(`devpit-node --env dev ${command}`);
      expect(r.code).toBe(1);
      expect(r.err).toContain("does not run as root");
    }
  }, 300_000);

  test("doctor says what is missing and how to fix it", async () => {
    const r = await sh(`${AS} devpit-node doctor`);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/FAIL\s+claude .*\n\s+fix: curl/);
    expect(r.out).toMatch(/warn\s+paired .*\n\s+fix: devpit-node pair/);
    expect(r.out).toMatch(/ok\s+service/);
    expect(r.out).toMatch(/ok\s+start at boot/);
  }, 60_000);

  test("it pairs from the terminal, with no browser, and the running service connects", async () => {
    await sh("install -m 755 /releases/cloud-stub /usr/local/bin/cloud-stub");
    await sh(
      "install -d -o devpit-node -g devpit-node ~devpit-node/.local ~devpit-node/.local/bin && install -o devpit-node -m 755 /releases/claude ~devpit-node/.local/bin/claude",
    );
    await startCloud();
    await eventually(async () => (await sh("curl -s http://127.0.0.1:8788/")).code === 0, 10_000);
    const r = await sh(
      `${AS} devpit-node pair --code --cloud http://127.0.0.1:8787 --name server-1`,
    );
    expect(r.out).toContain("WDJB-MJHT");
    expect(r.out).toContain("http://127.0.0.1:8787/pair");
    expect(r.code).toBe(0);
    await eventually(async () => (await cloud()).open === 1, 20_000, 500);
    expect((await sh(`${AS} mkdir -p work/app`)).code).toBe(0);
    expect((await sh(`${AS} devpit-node folders add work/app`)).code).toBe(0);
    const doctor = await sh(`${AS} devpit-node doctor`);
    expect(doctor.out).not.toContain("FAIL");
    expect(doctor.out).toMatch(/ok\s+cloud\s+connected to/);
    expect(doctor.code).toBe(0);
  }, 90_000);

  test("a session opens, and outlives the node killed under it", async () => {
    await send({
      type: "session.start",
      sessionId: "s1",
      agentId: "dev1",
      taskId: "task1",
      folder: "/var/lib/devpit-node/work/app",
      cli: "claude",
      purpose: "task",
      brief: "Say hello",
      // An agent's would wait while the computer these containers share is loaded.
      priority: "operator",
      mcp: { servers: [], loadCliServers: false },
    });
    await eventually(async () => (await idle()) > 0, 30_000, 500);
    const [node, tmux] = [await pid(), await tmuxPid()];
    expect(tmux).not.toBe("");
    const before = (await hellos()).length;
    await sh(`kill -9 ${node}`);
    await eventually(async () => (await hellos()).length > before, 30_000, 500);
    expect(await pid()).not.toBe(node);
    expect(await tmuxPid()).toBe(tmux);
    // Taken back, not only alive: it still takes a message and goes idle again.
    const turns = await idle();
    await send({ type: "session.send", sessionId: "s1", kind: "operator", text: "still there?" });
    await eventually(async () => (await idle()) > turns, 30_000, 500);
  }, 120_000);

  test("it connects again by itself after the cloud goes away", async () => {
    await sh("systemctl stop cloud-stub");
    await Bun.sleep(5000);
    expect((await sh(`${AS} devpit-node status`)).out).toContain("Connected:  no");
    await startCloud();
    await eventually(async () => (await cloud()).open === 1, 60_000, 500);
  }, 90_000);

  test("an update restarts the service on the new version, sessions kept, and says so to the cloud", async () => {
    const tmux = await tmuxPid();
    const r = await sh("devpit-node update --from /releases/next");
    expect(r.out + r.err).toContain(`to ${next}`);
    expect(r.code).toBe(0);
    expect((await sh("devpit-node --version")).out.trim()).toBe(next);
    expect((await hellos()).at(-1)).toMatchObject({ node: { version: next } });
    expect(await tmuxPid()).toBe(tmux);
    // The session the version before opened is this one's now.
    const turns = await idle();
    await send({ type: "session.send", sessionId: "s1", kind: "operator", text: "and now?" });
    await eventually(async () => (await idle()) > turns, 30_000, 500);
  }, 120_000);

  test("a release whose node does not stay up is undone", async () => {
    const tmux = await tmuxPid();
    const r = await sh(`devpit-node update --from /releases/broken${own}`);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`Going back to ${next}`);
    expect(r.err).toContain(`${next} is running again`);
    expect((await sh("devpit-node --version")).out.trim()).toBe(next);
    await eventually(async () => (await cloud()).open === 1, 30_000, 500);
    expect(await tmuxPid()).toBe(tmux);
  }, 180_000);

  test("abuse case: a release that fails its checksum, or comes over plain http, installs nothing", async () => {
    const node = await pid();
    const bad = await sh(`devpit-node update --from /releases/tampered${own}`);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("does not match its checksum");
    expect((await sh("devpit-node update --from http://127.0.0.1:8787")).code).toBe(1);
    expect((await sh("sh /releases/first/node.sh --from /releases/tampered")).code).toBe(1);
    expect((await sh("ls -A /opt/devpit-node | grep staging")).out).toBe("");
    const log = (await sh("cat /opt/devpit-node/updates.log")).out;
    expect(log).toContain(`${first} to ${next} from /releases/next: done`);
    expect(log).toMatch(/to 99\.0\.1 from \/releases\/broken: undone: .*ExecMainStatus=1/);
    expect(log).toMatch(/to 99\.0\.2 from \/releases\/tampered: refused: .*checksum/);
    expect((await sh("devpit-node --version")).out.trim()).toBe(next);
    expect(await pid()).toBe(node);
  }, 90_000);

  test("it comes back by itself when the server restarts", async () => {
    local(["docker", "restart", "-t", "20", name]);
    await eventually(async () => (await startCloud()).code === 0, 30_000, 1000);
    await eventually(async () => (await cloud()).open === 1, 60_000, 500);
    // The reboot ended tmux: the node reports the session ended rather than losing it.
    await eventually(
      async () =>
        (await cloud()).received.some(
          (m) => m.type === "session.ended" && m.sessionId === "s1" && m.reason === "lost",
        ),
      30_000,
      500,
    );
    const uninstall = await sh("devpit-node service uninstall");
    expect(uninstall.code).toBe(0);
    expect((await sh("devpit-node service status")).out).toContain("not installed");
  }, 180_000);
});

/** The same computer, as a desktop: an account of its own, its own systemd. Not from a release that updates by hand. */
describe.if(enabled && !from && !published)("an account of its own", () => {
  const op = (line: string) =>
    sh(
      `sudo -u op env HOME=/home/op XDG_RUNTIME_DIR=/run/user/1500 PATH=/home/op/.local/bin:/usr/bin:/bin bash -c '${line}'`,
    );
  const inUse = async () => (await op("devpit-node --version")).out.trim();
  const log = async () =>
    (await op("cat ~/.local/share/devpit-node/updates.log 2>/dev/null")).out.trim().split("\n");
  let serial = 1;
  /** Publishes one of the releases, let out to so many computers of a hundred. */
  async function letOut(folder: string, version: string, percent: number) {
    const text = `${JSON.stringify({ version, percent, serial: serial++ })}\n`;
    await writeFile(join(dir, "rollout"), text + sign(key, ROLLOUT, text));
    const r = await sh(
      `mkdir -p /out && cp /releases/${folder}/* /out/ && cp /releases/rollout /out/ROLLOUT && chmod -R a+rX /out`,
    );
    expect(r.err).toBe("");
  }
  const turn = {
    type: "turn.start",
    turnId: "t9",
    agent: { id: "assistant1", type: "assistant", name: "Main", prompt: "x", cli: "claude" },
    input: { source: "operator", text: "please-hang" },
    mcp: { servers: [], loadCliServers: false },
  };

  test("it installs for the account, pairs and opens a session", async () => {
    await sh("systemctl stop cloud-stub; systemctl reset-failed cloud-stub");
    await sh("install -m 755 /releases/cloud-stub /usr/local/bin/cloud-stub");
    await sh(
      "command -v tmux git ssh-keygen || { apt-get update -qq; apt-get install -y -qq tmux git openssh-client; }",
    );
    await startCloud();
    await sh("useradd --create-home --uid 1500 --shell /bin/bash op");
    // No logind in the container to say where its runtime folder is.
    await sh(
      `mkdir -p /etc/systemd/system/user@1500.service.d && printf '[Service]\\nEnvironment=XDG_RUNTIME_DIR=/run/user/1500\\n' > /etc/systemd/system/user@1500.service.d/test.conf && systemctl daemon-reload`,
    );
    expect((await sh("systemctl start user@1500")).code).toBe(0);
    await sh("install -d -o op -g op ~op/.local ~op/.local/bin");
    await sh("install -o op -m 755 /releases/claude ~op/.local/bin/claude");
    const r = await op("sh /releases/first/install.sh --from /releases/first");
    expect(r.out + r.err).toContain("Installed and started");
    expect(r.code).toBe(0);
    // Where its releases come from, in this test alone.
    const unit = "~op/.config/systemd/user/devpit-node.service";
    await sh(`sed -i '/^ExecStart/a Environment=DEVPIT_NODE_UPDATE_FROM=/out' ${unit}`);
    await op("systemctl --user daemon-reload && systemctl --user restart devpit-node");
    const paired = await op("devpit-node pair --code --cloud http://127.0.0.1:8787 --name desk");
    expect(paired.code).toBe(0);
    await eventually(async () => (await cloud()).open === 1, 20_000, 500);
    await op("mkdir -p ~/work && devpit-node folders add ~/work");
    await send({
      type: "session.start",
      sessionId: "s1",
      agentId: "dev1",
      taskId: "task1",
      folder: "/home/op/work",
      cli: "claude",
      purpose: "task",
      brief: "Say hello",
      priority: "operator",
      mcp: { servers: [], loadCliServers: false },
    });
    await eventually(async () => (await idle()) > 0, 30_000, 500);
  }, 240_000);

  test("it takes a new version by itself, not while an agent works, and keeps the session", async () => {
    await send(turn);
    await eventually(
      async () => (await cloud()).received.some((m) => m.type === "turn.event"),
      20_000,
      500,
    );
    await letOut("next", next, 100);
    // Far past the time an idle one takes.
    await Bun.sleep(30_000);
    expect(await inUse()).toBe(first);
    const tmux = (await sh("pgrep -u op -x 'tmux: server'")).out.trim();
    expect(tmux).not.toBe("");
    await send({ type: "turn.cancel", turnId: "t9" });
    await eventually(async () => (await inUse()) === next, 120_000, 1000);
    await eventually(
      async () => JSON.stringify((await hellos()).at(-1)).includes(next),
      60_000,
      500,
    );
    await eventually(
      async () => (await log()).at(-1)?.endsWith("by itself: done") ?? false,
      60_000,
    );
    expect((await sh("pgrep -u op -x 'tmux: server'")).out.trim()).toBe(tmux);
    const turns = await idle();
    await send({ type: "session.send", sessionId: "s1", kind: "operator", text: "and now?" });
    await eventually(async () => (await idle()) > turns, 30_000, 500);
  }, 300_000);

  test("one that does not connect is undone by itself, and the cloud is told", async () => {
    await letOut("deaf", "99.0.3", 100);
    await op("systemctl --user restart devpit-node");
    await eventually(async () => (await log()).at(-1)?.includes("99.0.3") ?? false, 240_000, 2000);
    expect((await log()).at(-1)).toContain("by itself: undone");
    expect(await inUse()).toBe(next);
    await eventually(
      async () =>
        (await cloud()).received.some(
          (m) =>
            m.type === "settings.state" &&
            m.settings.checks?.some((c) => c.id === "update" && c.detail?.startsWith("99.0.3")),
        ),
      60_000,
      500,
    );
  }, 360_000);
});
