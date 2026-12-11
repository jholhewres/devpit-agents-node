import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  InMemoryBackend,
  type Logger,
  McpServer,
  Memory,
  type ProcessIdentity,
} from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("a refused report summary is never logged as saved", async () => {
  const home = await tempHome();
  const dir = join(home.home, "memory");
  await mkdir(dir, { recursive: true });
  // This session's own share of project p1 is full: the node must refuse its next save there.
  const index: Record<string, string> = {};
  for (let i = 0; i < 5000; i++) index[`m${i}`] = "project:p1|session:s1";
  await Bun.write(join(dir, "index.json"), JSON.stringify(index));
  // The node reads its index only when it is private to it.
  await chmod(join(dir, "index.json"), 0o600);
  const logged: Array<{ level: string; message: string }> = [];
  const at = (level: string) => (message: string) => {
    logged.push({ level, message });
  };
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
  const memory = new Memory({ backend: new InMemoryBackend(), dir, logger, gitScopes: false });
  const mcp = new McpServer({
    forward: async () => ({ ok: true, content: [{ type: "text", text: "reported" }] }),
    version: "0",
  });
  memory.rememberReports(mcp);
  mcp.start();
  try {
    const session: ProcessIdentity = {
      category: "session",
      accountId: "acc1",
      agentId: "t1",
      sessionId: "s1",
      taskId: "task9",
      projectId: "p1",
    };
    await mcp.handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          authorization: `Bearer ${mcp.grant(session)}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "report",
            arguments: { status: "done", summary: "Fixed the flaky login test" },
          },
        }),
      }),
      "unix",
    );
    const refused = () => logged.some((l) => l.level === "warn" && l.message === "memory refused");
    for (let i = 0; i < 100 && !refused(); i++) await Bun.sleep(20);
    expect(refused()).toBe(true);
    await Bun.sleep(50);
    const claimed = logged.some(
      (l) => l.level === "info" && l.message === "saved a session report in its project's memory",
    );
    if (claimed) throw new Error("devpit-hole h4: a refused report summary was logged as saved");
  } finally {
    mcp.stop();
    await home.cleanup();
  }
});
