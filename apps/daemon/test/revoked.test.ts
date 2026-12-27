import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AllowList,
  type Credentials,
  EXIT_ENDED,
  isRevoked,
  markRevoked,
  nodePaths,
  SpecialistStore,
  saveCredentials,
  tmuxSocketFor,
} from "@devpit/node-core";
import type { CloudToNode } from "@devpit/protocol";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { eventually, FakeCloud, sleep, until } from "../../../packages/core/test/fake-cloud.ts";
import { tempHome } from "../../../packages/core/test/helpers.ts";
import {
  pentest,
  runGrant,
  sampleProject,
  signedList,
  signedPackage,
  testKey,
} from "../../../packages/core/test/specialist-kit.ts";
import { fakeClaudeE2e } from "./fake-claude-e2e.ts";

/**
 * A node as its service runs it, with a turn, a NanoBot, a session and an
 * attack going on, when its cloud takes the computer back or only goes away.
 * Claude Code, devflow and Docker are stand-ins; tmux is real.
 */
const tmuxBin = Bun.which("tmux");
const src = new URL("../src/main.ts", import.meta.url).pathname;
const core = new URL("../../../packages/core/src/index.ts", import.meta.url).pathname;
/** Set to an image by its digest that this computer has, the attack's container is a real one. */
const realImage = process.env.DEVPIT_TEST_REAL_IMAGE;
const IMAGE = realImage ?? `node@sha256:${"ab".repeat(32)}`;

let home: Awaited<ReturnType<typeof tempHome>>;
let dir: string;
let work: string;
let transcript: string;
let cloud: FakeCloud;
let env: Record<string, string>;
let paths: ReturnType<typeof nodePaths>;
let node: ReturnType<typeof Bun.spawn> | undefined;
let log: string;
let answer: (() => CloudToNode | undefined) | undefined;
let down: boolean;
const publisher = testKey("specialists-test");
const signer = testKey("cloud-1");
const welcome = (): CloudToNode => ({
  v: 1,
  type: "welcome",
  nodeId: "n1",
  accountId: "acc1",
  heartbeatSec: 30,
  approvalKeys: [signer.key],
  capabilities: ["specialists"],
});
const credentials = (token: string): Credentials => ({
  nodeId: "n1",
  accountId: "acc1",
  token,
  cloud: cloud.url,
  pairedAt: "2026-12-19T12:00:00.000Z",
});
const TOKEN = "first-node-token-0123456789abcdefghijklmnop";

beforeEach(async () => {
  home = await tempHome("dpn-revoked-");
  dir = await realpath(home.home);
  [answer, down, log, node] = [undefined, false, "", undefined];
  cloud = new FakeCloud({ onHello: () => (answer ?? welcome)(), down: () => down });
  paths = nodePaths(join(dir, "node"));
  const bin = join(dir, "bin");
  await fakeClaudeE2e(bin);
  if (!realImage)
    await fakeBin(bin, "docker", '[ "$1" = context ] && echo unix:///var/run/docker.sock; exit 0');
  work = join(dir, "shop");
  await sampleProject(work);
  const projects = join(dir, "home", ".claude", "projects", "shop");
  await mkdir(projects, { recursive: true });
  transcript = join(projects, "0f9a7c1e-talk.jsonl");
  await writeFile(transcript, '{"type":"user"}\n');
  await saveCredentials(paths, credentials(TOKEN));
  const allowList = new AllowList(paths.allowlist, paths.home);
  await allowList.load();
  await allowList.add(work);

  // A Specialist that is there already, with a devflow that never ends its attack.
  const devflow = join(paths.specialists, "tools", "devflow", "0.8.0");
  const binary = await fakeBin(
    devflow,
    "devflow",
    'shift 2; [ "$1" = doctor ] && { echo "ok  the attack is ready here: yes"; exit 0; }\n' +
      '/usr/bin/mkdir -p "$XDG_CACHE_HOME/tree"; echo copied > "$XDG_CACHE_HOME/tree/code.js"\n' +
      `docker run --rm --network none --name "devflow-exploit-$$-1" ${IMAGE} sleep 300 >/dev/null 2>&1 &\n` +
      "/usr/bin/sleep 700",
  );
  const sum = new Bun.CryptoHasher("sha256").update(await Bun.file(binary).bytes()).digest("hex");
  await writeFile(join(devflow, "sha256"), sum);
  const store = new SpecialistStore(paths.specialists, [publisher.key]);
  await store.withdraw(signedList(publisher));
  await store.add(
    signedPackage(
      publisher,
      pentest({
        install: [
          {
            tool: "devflow",
            version: "0.8.0",
            archives: { "linux-x64": { sha256: "ab".repeat(32), bytes: 1 } },
          },
        ],
        runtimes: [{ id: "node-22", image: IMAGE, bytes: { x64: 1 } }],
      }),
    ),
  );
  // The node itself, knowing one more key than devpit's.
  await writeFile(
    join(dir, "entry.ts"),
    `import { SPECIALIST_KEYS } from ${JSON.stringify(core)};
(SPECIALIST_KEYS as unknown[]).push(${JSON.stringify(publisher.key)});
await import(${JSON.stringify(src)});\n`,
  );
  env = {
    HOME: join(dir, "home"),
    DEVPIT_NODE_HOME: paths.home,
    PATH: `${bin}:${dirname(tmuxBin ?? "/usr/bin/tmux")}:${dirname(process.execPath)}:/usr/bin:/bin`,
    FAKE_TRANSCRIPT: transcript,
  };
});
afterEach(async () => {
  node?.kill("SIGKILL");
  Bun.spawnSync(["tmux", "-L", tmuxSocketFor(paths.home), "kill-server"]);
  for (const { pid } of running()) process.kill(pid, "SIGKILL");
  cloud.stop();
  await home.cleanup();
});

function start(how: "--service" | "--app" = "--service") {
  const proc = Bun.spawn([process.execPath, join(dir, "entry.ts"), "run", how], {
    env,
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  node = proc;
  void (async () => {
    for await (const chunk of proc.stderr) log += new TextDecoder().decode(chunk);
  })();
  return proc;
}

/** What runs for this test's computer but the node, by what they were given. */
function running(): { pid: number; cmd: string }[] {
  const found: { pid: number; cmd: string }[] = [];
  for (const name of readdirSync("/proc").filter((n) => /^\d+$/.test(n)))
    try {
      if (!readFileSync(`/proc/${name}/environ`, "utf8").includes(dir)) continue;
      const cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      if (Number(name) !== node?.pid && cmd && !cmd.startsWith("tmux"))
        found.push({ pid: Number(name), cmd });
    } catch {
      // Gone meanwhile, or another account's.
    }
  return found;
}
const sessions = () =>
  Bun.spawnSync(["tmux", "-L", tmuxSocketFor(paths.home), "list-sessions", "-F", "#{session_name}"])
    .stdout.toString()
    .trim();
const state = () =>
  Bun.file(paths.state)
    .json()
    .catch(() => ({}));
const refused = (reason: string) =>
  eventually(async () => (await state()).refusedReason === reason, 20_000);
/** How many of the turn's, the NanoBot's and the attack's long programs run. */
const headless = () => running().filter(({ cmd }) => /sleep [67]00$/.test(cmd)).length;

async function session() {
  cloud.send({
    v: 1,
    type: "session.start",
    sessionId: "s1",
    agentId: "dev1",
    taskId: "task1",
    folder: work,
    cli: "claude",
    purpose: "task",
    brief: "Look around",
    mcp: { servers: [], loadCliServers: false },
  });
  await cloud.waitFor("session.state", (m) => m.sessionId === "s1" && m.state === "idle", 30_000);
}
const turn = (turnId: string) =>
  cloud.send({
    v: 1,
    type: "turn.start",
    turnId,
    agent: { id: "as1", type: "assistant", name: "Main", prompt: "Be brief.", cli: "claude" },
    input: { source: "operator", text: "please-hang" },
    mcp: { servers: [], loadCliServers: false },
  });
/** One of each kind, all going on. */
async function everything(how?: "--app") {
  const node = start(how);
  await cloud.waitFor("settings.state", () => true, 30_000);
  turn("t1");
  cloud.send({
    v: 1,
    type: "nanobot.start",
    runId: "nb1",
    nanobot: { id: "bot1", name: "Invoices" },
    model: "haiku",
    instruction: "Keep only invoices due this week.",
    fields: [{ name: "amount", about: "How much" }],
    items: [{ subject: "please-hang" }],
    answers: [],
  });
  const approval = runGrant(signer, work, { runId: "r1" });
  cloud.send({ v: 1, type: "specialist.start", runId: "r1", approval, scope: { kind: "free" } });
  await session();
  await until(() => headless() === 3, 30_000).catch(() => {
    throw new Error(`not all started: ${JSON.stringify(running())}\n${log}`);
  });
  return node;
}

/** The closed conversation can be opened again. */
const keptOpenable = () =>
  eventually(
    async () =>
      (
        await Bun.file(paths.closedSessions)
          .text()
          .catch(() => "")
      ).includes("0f9a7c1e-talk"),
    10_000,
  );
/** What an attack keeps of the project, while it runs. */
const copies = () => Array.from(new Bun.Glob("**/code.js").scanSync(paths.run));
const containers = () =>
  realImage
    ? Bun.spawnSync(["docker", "ps", "-aq", "--filter", "name=devflow-exploit-"])
        .stdout.toString()
        .trim()
    : "";

describe.if(tmuxBin !== null && process.platform === "linux")("a computer", () => {
  test("revoked ends all its work, takes no other, and stays so until it is paired again", async () => {
    await everything();
    const seen = cloud.connections;
    // Work sent behind the refusal, on a socket the cloud did not close yet.
    cloud.send({ v: 1, type: "refused", reason: "revoked" });
    turn("t2");
    cloud.send({
      v: 1,
      type: "session.send",
      sessionId: "s1",
      id: "m1",
      kind: "operator",
      text: "one more",
    });
    await until(() => running().length === 0, 30_000).catch(() => {});
    expect(running()).toEqual([]);
    await until(() => sessions() === "", 10_000);
    await refused("revoked");
    expect(await isRevoked(paths, TOKEN)).toBe(true);
    // What is the person's stays, and how to open the conversation again too.
    expect(await Bun.file(transcript).text()).toBe('{"type":"user"}\n');
    expect(await Bun.file(join(work, "src", "a.js")).exists()).toBe(true);
    await keptOpenable();

    // Started again it asks the cloud nothing and starts nothing.
    node?.kill("SIGTERM");
    expect(await node?.exited).toBe(0);
    await rm(paths.state);
    const again = start();
    await refused("revoked");
    expect(cloud.connections).toBe(seen);
    expect(running()).toEqual([]);

    // Paired again, the service starts anew and works.
    await saveCredentials(paths, credentials("other-node-token-0123456789abcdefghijklmnop"));
    expect(await again.exited).toBe(0);
    cloud.received.length = 0;
    start();
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    expect(sessions()).toContain("dp-s1");
  }, 120_000);

  test("revoked as its node died ends what was left when it starts", async () => {
    start();
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    node?.kill("SIGKILL");
    await node?.exited;
    await markRevoked(paths, TOKEN);
    const seen = cloud.connections;
    start();
    await until(() => sessions() === "", 30_000);
    await refused("revoked");
    expect(cloud.connections).toBe(seen);
    // Not taken back first: what waited in it would be typed.
    expect(log).toContain("session is of a pairing the cloud revoked; ended");
    await keptOpenable();
  }, 90_000);

  test("whose app quits ends all its work, tells the cloud, and can open the conversation again", async () => {
    const app = await everything("--app");
    app.stdin.write("quit\n");
    app.stdin.flush();
    expect(await app.exited).toBe(EXIT_ENDED);
    expect(running()).toEqual([]);
    expect(sessions()).toBe("");
    const ended = await cloud.waitFor("session.ended", (m) => m.sessionId === "s1");
    expect(ended).toMatchObject({ reason: "stopped" });
    expect(await isRevoked(paths, TOKEN)).toBe(false);
    expect(await Bun.file(transcript).text()).toBe('{"type":"user"}\n');
    await keptOpenable();
  }, 90_000);

  test("whose app dies ends its node, and the next one takes the session back", async () => {
    const app = start("--app");
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    app.stdin.end();
    expect(await app.exited).toBe(0);
    expect(sessions()).toContain("dp-s1");
    cloud.received.length = 0;
    const next = start("--app");
    await cloud.waitFor("session.state", (m) => m.sessionId === "s1", 30_000);
    // Paired again it ends by itself, though the app still holds what it reads.
    await saveCredentials(paths, credentials("other-node-token-0123456789abcdefghijklmnop"));
    expect(await next.exited).toBe(0);
    expect(sessions()).toContain("dp-s1");
  }, 90_000);

  test("whose node was paused ends what it left when the app quits", async () => {
    const app = start("--app");
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    app.stdin.end();
    expect(await app.exited).toBe(0);
    cloud.received.length = 0;
    const last = start("--app");
    last.stdin.write("quit\n");
    last.stdin.flush();
    expect(await last.exited).toBe(EXIT_ENDED);
    expect(sessions()).toBe("");
    expect(cloud.received.map(({ message }) => message.type)).toContain("session.ended");
    await keptOpenable();
  }, 90_000);

  test("not paired has nothing to finish: its app quits at once", async () => {
    await rm(paths.credentials, { force: true });
    const app = start("--app");
    app.stdin.write("finish\n");
    app.stdin.flush();
    expect(await app.exited).toBe(EXIT_ENDED);
  }, 30_000);

  test("whose app waits for the work to finish goes on while a turn runs, and ends with the last", async () => {
    const app = start("--app");
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    turn("t1");
    await until(() => headless() === 1, 30_000);
    app.stdin.write("finish\n");
    app.stdin.flush();
    await sleep(5000);
    expect(app.exitCode).toBeNull();
    expect(headless()).toBe(1);
    cloud.send({ v: 1, type: "turn.cancel", turnId: "t1" });
    // The session at rest does not hold it.
    expect(await app.exited).toBe(EXIT_ENDED);
    expect(sessions()).toBe("");
    await keptOpenable();
  }, 90_000);

  test("whose cloud goes away, fails, starts again or refuses its version goes on", async () => {
    await everything();
    /** A turn ends with the connection, as ever; the rest never does. */
    const goesOn = async () => {
      // An end would begin at once: long enough to see it.
      await sleep(1000);
      expect(headless()).toBeGreaterThanOrEqual(2);
      expect(sessions()).toContain("dp-s1");
      expect(await isRevoked(paths, TOKEN)).toBe(false);
    };
    const back = async (before: number) => until(() => cloud.connections > before, 30_000);

    let before = cloud.connections;
    cloud.dropAll();
    await back(before);
    await goesOn();

    down = true;
    before = cloud.connections;
    cloud.dropAll();
    await eventually(async () => (await state()).connection === "offline", 10_000);
    await goesOn();
    down = false;
    await back(before);

    answer = () => ({ v: 1, type: "refused", reason: "outdated" });
    cloud.dropAll();
    await refused("outdated");
    await goesOn();
  }, 120_000);

  test("whose node was killed in the middle of an attack keeps no copy of the project", async () => {
    start();
    await cloud.waitFor("settings.state", () => true, 30_000);
    const approval = runGrant(signer, work, { runId: "r1" });
    cloud.send({ v: 1, type: "specialist.start", runId: "r1", approval, scope: { kind: "free" } });
    await until(() => headless() === 1 && copies().length === 1, 30_000);
    if (realImage) await until(() => containers() !== "", 30_000);
    node?.kill("SIGKILL");
    await node?.exited;
    expect(copies()).toHaveLength(1);
    start();
    // The folder of a copy goes a moment after its files.
    const kept = () => readdirSync(join(paths.run, "specialists"));
    await until(() => headless() === 0 && copies().length === 0 && !kept().length, 40_000, 100);
    expect(containers()).toBe("");
  }, 120_000);

  for (const reason of ["invalid_token", "replaced"] as const)
    test(`refused as ${reason} keeps its sessions`, async () => {
      start();
      await cloud.waitFor("settings.state", () => true, 30_000);
      await session();
      cloud.send({ v: 1, type: "refused", reason });
      await refused(reason);
      await sleep(1000);
      expect(sessions()).toContain("dp-s1");
      expect(await isRevoked(paths, TOKEN)).toBe(false);
    }, 60_000);

  test("whose pairing cannot be read ends no session: it may be another's by now", async () => {
    const first = start();
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    await chmod(paths.credentials, 0o666);
    cloud.send({ v: 1, type: "refused", reason: "revoked" });
    expect(await first.exited).toBe(0);
    expect(sessions()).toContain("dp-s1");
    expect(await isRevoked(paths, TOKEN)).toBe(false);
  }, 60_000);

  test("paired again in its place keeps its sessions: the token that was revoked is the old one", async () => {
    const first = start();
    await cloud.waitFor("settings.state", () => true, 30_000);
    await session();
    // As `pair --force` does: the new pairing is kept, then the old token is revoked.
    const token = "other-node-token-0123456789abcdefghijklmnop";
    await saveCredentials(paths, credentials(token));
    cloud.send({ v: 1, type: "refused", reason: "revoked" });
    expect(await first.exited).toBe(0);
    expect(sessions()).toContain("dp-s1");
    expect(await isRevoked(paths, token)).toBe(false);
    expect(await isRevoked(paths, TOKEN)).toBe(false);
  }, 60_000);
});
