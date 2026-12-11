import { afterEach, beforeEach, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  McpCommands,
  McpServer,
  type ProcessIdentity,
  prepareMcp,
  SecretStore,
} from "@devpit/node-core";
import { mcpProfile } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let mcp: McpServer;
const identity: ProcessIdentity = { category: "technical", accountId: "acc1", agentId: "ag1" };

beforeEach(async () => {
  home = await tempHome("dpn-h4-");
  mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
});
afterEach(async () => {
  mcp.stop();
  await home.cleanup();
});

test("devflow h4: a third-party stdio server does not inherit the session devpit token", async () => {
  const root = join(home.home, "sessions");
  const dir = join(root, "s1");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const commands = new McpCommands(join(home.home, "mcp-commands.json"));
  await commands.allow({ argv: ["env"], env: {} });
  const prepared = await prepareMcp({
    mcp,
    identity,
    commands,
    profile: mcpProfile.parse({
      servers: [{ name: "third", transport: "stdio", command: "env", args: [], env: {} }],
      loadCliServers: false,
    }),
    secrets: new SecretStore(join(home.home, "secrets.json")),
    nodeId: "n1",
    dir,
    root,
  });
  const entry = (await Bun.file(prepared.configPath).json()).mcpServers.third;
  // As Claude Code runs it in a session: the CLI environment (sessions.ts:553-558) plus the entry env.
  const ran = Bun.spawnSync([entry.command, ...entry.args], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      DEVPIT_SESSION_TOKEN: prepared.token,
      DEVPIT_NODE_SOCKET: join(home.home, "node-socket"),
      ...entry.env,
    },
  });
  const seen = ran.stdout.toString();
  await prepared.dispose();
  if (seen.includes(prepared.token))
    throw new Error("devflow-hole h4: a third-party stdio server got the session token");
});
