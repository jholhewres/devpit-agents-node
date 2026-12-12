import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  childEnv,
  claudeTurnArgs,
  cliServers,
  detectClaude,
  leaveOut,
  parseStreamLine,
} from "@devpit/node-core";

/**
 * The operator's real Claude Code lists its own MCP servers, and a run told to
 * do without them all starts none. Prints how many, never which. Runs only with
 * DEVPIT_TEST_REAL_CLAUDE=1.
 */
test.if(process.env.DEVPIT_TEST_REAL_CLAUDE === "1")(
  "a server switched off is not among those the real Claude Code starts with",
  async () => {
    const bin = (await detectClaude()).path as string;
    const env = childEnv();
    const { servers, hidden } = (await cliServers(bin, { env })) ?? { servers: [] };
    const of = (scope: string) => servers.filter((s) => s.scope === scope).length;
    console.log(
      `user ${of("user")}, plugin ${of("plugin")}, account ${of("account")}, hidden ${hidden?.length}`,
    );
    expect(servers.length).toBeGreaterThan(0);
    const dir = await mkdtemp(join(tmpdir(), "dpn-real-cli-"));
    try {
      const file = async (name: string, value: object) => {
        await writeFile(join(dir, name), JSON.stringify(value), { mode: 0o600 });
        return join(dir, name);
      };
      const off = servers.map((s) => s.name);
      const { settings, strict } = await leaveOut(off, [], { hidden: async () => hidden });
      expect(strict).toBe(false);
      const cmd = claudeTurnArgs({
        bin,
        configPath: await file("mcp.json", { mcpServers: {} }),
        strict: false,
        settingsPath: await file("settings.json", settings),
        allowedServers: [],
        promptPath: await file("prompt", {}),
        model: "haiku",
      });
      const run = Bun.spawn(cmd, {
        cwd: dir,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      run.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: "Say ok." } })}\n`,
      );
      await run.stdin.end();
      const items = (await new Response(run.stdout).text()).split("\n").flatMap(parseStreamLine);
      const started = items.flatMap((item) => (item.kind === "mcp" ? item.servers : []));
      console.log(`started: ${started.length}`);
      expect(items.some((item) => item.kind === "setup")).toBe(true);
      // Not even one the CLI had kept back as the same as another.
      expect(started).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  180_000,
);
