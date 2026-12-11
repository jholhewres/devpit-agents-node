import { afterEach, beforeEach, test } from "bun:test";
import { mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { McpServer, type ProcessIdentity, prepareMcp, SecretStore } from "@devpit/node-core";
import { mcpProfile } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let mcp: McpServer;
const identity: ProcessIdentity = { category: "technical", accountId: "acc1", agentId: "ag1" };

beforeEach(async () => {
  home = await tempHome("dpn-h3-");
  mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
});
afterEach(async () => {
  mcp.stop();
  await home.cleanup();
});

test("devflow h3: the start-folder sweep never deletes through a linked .stdio-start", async () => {
  const root = join(home.home, "sessions");
  const outside = join(home.home, "outside");
  await mkdir(join(root, "s1"), { recursive: true, mode: 0o700 });
  await mkdir(outside, { mode: 0o700 });
  await writeFile(join(outside, "keep-me"), "an operator file");
  // Planted by anything running as the node user: an allowed stdio server, an approved session command.
  await symlink(outside, join(root, ".stdio-start"));
  const prepared = await prepareMcp({
    mcp,
    identity,
    profile: mcpProfile.parse({ servers: [], loadCliServers: false }),
    secrets: new SecretStore(join(home.home, "secrets.json")),
    nodeId: "n1",
    dir: join(root, "s1"),
    root,
  });
  await prepared.dispose();
  const kept = await stat(join(outside, "keep-me")).then(
    () => true,
    () => false,
  );
  if (!kept)
    throw new Error("devflow-hole h3: the sweep deleted a file through a linked .stdio-start");
});
