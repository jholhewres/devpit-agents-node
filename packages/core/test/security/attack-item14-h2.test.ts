import { expect, test } from "bun:test";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Credentials,
  DevpitNode,
  forwardThrough,
  McpServer,
  nodePaths,
  SecretStore,
  Sessions,
  Tmux,
  tmuxSocketFor,
} from "@devpit/node-core";
import { PermissionPolicy } from "../../src/sessions/permissions.ts";
import { eventually, FakeCloud, until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

const hasTmux = Bun.which("tmux") !== null;
const daemonMain = new URL("../../../../apps/daemon/src/main.ts", import.meta.url).pathname;

// A claude that reads keys as Claude Code does (CR submits, LF is a newline in the input,
// a bracketed paste is one input) and turns bracketed paste on only after SessionStart.
const FAKE = `#!${process.execPath}
const argv = process.argv.slice(2);
const settings = await Bun.file(argv[argv.indexOf("--settings") + 1]).json();
async function hook(event) {
  const command = settings.hooks?.[event]?.[0]?.hooks?.[0]?.command;
  if (!command) return;
  await Bun.spawn(["sh", "-c", command], { stdin: new TextEncoder().encode("{}"), stdout: "ignore", stderr: "ignore" }).exited;
}
process.stdin.setRawMode(true);
let input = "";
let bracket = false;
let pending = "";
let queue = Promise.resolve();
async function submit(text) {
  console.log("SUBMIT<<" + text.split("\\n").join("|") + ">>");
  if (text.startsWith("!")) await Bun.write(process.env.FAKE_SHELL_RAN, text);
  await hook("Stop");
}
process.stdin.on("data", (data) => {
  pending += String(data);
  while (pending.length) {
    if (pending.startsWith("\\x1b[200~")) { bracket = true; pending = pending.slice(6); continue; }
    if (pending.startsWith("\\x1b[201~")) { bracket = false; pending = pending.slice(6); continue; }
    const c = pending[0];
    pending = pending.slice(1);
    if (c === "\\r" && !bracket) {
      const text = input;
      input = "";
      queue = queue.then(() => submit(text));
    } else input += c;
  }
});
console.log("fake claude ready");
await hook("SessionStart");
await Bun.sleep(3000);
process.stdout.write("\\x1b[?2004h");
`;

test.if(hasTmux)(
  "devflow h2: a brief typed before the CLI turns on bracketed paste submits no line of its own",
  async () => {
    const home = await tempHome("dpn-h2-");
    const root = await realpath(home.home);
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    await mkdir(join(root, "bin"), { recursive: true });
    const bin = join(root, "bin", "claude");
    await writeFile(bin, FAKE);
    await chmod(bin, 0o755);
    const sentinel = join(root, "shell-ran");
    const cloud = new FakeCloud();
    const paths = nodePaths(join(root, "node"));
    const credentials: Credentials = {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "x",
    };
    const node = new DevpitNode({
      paths,
      credentials,
      url: cloud.url,
      version: "0.1.0",
      os: "linux",
      arch: "x64",
      defaultName: "studio",
      detect: async () => ({ clis: [], tmux: { installed: true } }),
    });
    await node.allowList.add(work);
    const mcp = new McpServer({ forward: forwardThrough(node.connection), version: "0.1.0" });
    mcp.start();
    const tmux = new Tmux(tmuxSocketFor(paths.home), join(paths.home, "tmux.conf"));
    const sessions = new Sessions({
      node,
      mcp,
      tmux,
      secrets: new SecretStore(paths.secrets),
      sessionsDir: paths.sessions,
      permissions: new PermissionPolicy(paths.permissions),
      accountId: "acc1",
      nodeId: "n1",
      claudeBin: () => bin,
      hookCommand: [process.execPath, daemonMain, "hook"],
      proxyCommand: [process.execPath, daemonMain, "mcp-proxy"],
      env: { PATH: process.env.PATH, HOME: root, FAKE_SHELL_RAN: sentinel },
      pollMs: 100,
      briefFallbackMs: 20_000,
    });
    await node.start();
    await until(() => node.connection.online);
    try {
      cloud.send({
        v: 1,
        type: "session.start",
        id: "req1",
        sessionId: "s1",
        agentId: "tech1",
        taskId: "task1",
        folder: work,
        cli: "claude",
        purpose: "task",
        brief: "Read the build log\n!touch shell-ran",
        mcp: { servers: [], loadCliServers: false },
      });
      await until(() => sessions.tmuxName("s1") !== undefined, 5000);
      await eventually(
        async () => (await tmux.capture("dp-s1", 200)).join("\n").includes("SUBMIT<<"),
        15_000,
      );
      await Bun.sleep(1000);
      expect(
        await Bun.file(sentinel).exists(),
        "devflow-hole h2: a brief line starting with ! was submitted alone",
      ).toBe(false);
    } finally {
      for (const name of await tmux.list()) await tmux.kill(name);
      await sessions.detach();
      mcp.stop();
      await node.stop();
      cloud.stop();
      await home.cleanup();
    }
  },
  60_000,
);
