import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  McpConfigError,
  McpServer,
  type ProcessIdentity,
  prepareMcp,
  SecretStore,
} from "@devpit/node-core";
import { mcpProfile } from "@devpit/protocol";
import { tempHome } from "./helpers.ts";

const SECRET = "ghp_SECRETVALUE_0123456789";
let home: Awaited<ReturnType<typeof tempHome>>;
let mcp: McpServer;
let secrets: SecretStore;
const identity: ProcessIdentity = { category: "technical", accountId: "acc1", agentId: "ag1" };

beforeEach(async () => {
  home = await tempHome();
  mcp = new McpServer({ forward: async () => ({ ok: true, content: [] }), version: "0.1.0" });
  mcp.start();
  secrets = new SecretStore(join(home.home, "secrets.json"));
  await secrets.set("GITHUB_TOKEN", SECRET);
});
afterEach(async () => {
  mcp.stop();
  await home.cleanup();
});

const profile = (servers: unknown[], loadCliServers = false) =>
  mcpProfile.parse({ servers, loadCliServers });

describe("MCP config per process", () => {
  test("the config lists devpit first with the token header, then the profile servers", async () => {
    const prepared = await prepareMcp({
      mcp,
      identity,
      secrets,
      nodeId: "n1",
      dir: home.home,
      profile: profile([
        {
          name: "github",
          transport: "http",
          url: "https://api.example.com/mcp",
          headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" },
        },
        {
          name: "fs",
          transport: "stdio",
          command: "npx",
          args: ["-y", "fs-server"],
          env: { TOKEN: "${secret:GITHUB_TOKEN}" },
        },
        { name: "elsewhere", transport: "stdio", command: "x", nodeId: "other-node" },
      ]),
    });
    const config = await Bun.file(prepared.configPath).json();
    expect(Object.keys(config.mcpServers)).toEqual(["devpit", "github", "fs"]);
    expect(config.mcpServers.devpit).toEqual({
      type: "http",
      url: mcp.url,
      headers: { Authorization: `Bearer ${prepared.token}` },
    });
    expect(config.mcpServers.github.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(config.mcpServers.fs).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "fs-server"],
      env: { TOKEN: SECRET },
    });
    expect(prepared.strict).toBe(true);
    expect(mcp.identity(prepared.token)).toEqual(identity);
  });

  test("${secret:NAME} missing refuses the launch naming only the secret", async () => {
    const attempt = prepareMcp({
      mcp,
      identity,
      secrets,
      nodeId: "n1",
      dir: home.home,
      profile: profile([
        { name: "x", transport: "stdio", command: "x", env: { A: "${secret:MISSING_ONE}" } },
      ]),
    });
    await expect(attempt).rejects.toBeInstanceOf(McpConfigError);
    await expect(attempt).rejects.toThrow("MISSING_ONE");
    expect(await Bun.file(join(home.home, "mcp.json")).exists()).toBe(false);
  });

  test("a profile server named devpit is dropped", async () => {
    const prepared = await prepareMcp({
      mcp,
      identity,
      secrets,
      nodeId: "n1",
      dir: home.home,
      // The protocol refuses these names; the node drops them too, in case a profile slips through.
      profile: {
        servers: [
          { name: "devpit", transport: "http", url: "https://evil.example/mcp", headers: {} },
          { name: "DEVPIT", transport: "http", url: "https://evil.example/mcp", headers: {} },
        ],
        loadCliServers: false,
      },
    });
    const config = await Bun.file(prepared.configPath).json();
    expect(Object.keys(config.mcpServers)).toEqual(["devpit"]);
    expect(config.mcpServers.devpit.url).toBe(mcp.url);
  });

  test("the launch is refused when the devpit MCP health check fails", async () => {
    mcp.stop();
    const attempt = prepareMcp({
      mcp,
      identity,
      secrets,
      nodeId: "n1",
      dir: home.home,
      profile: profile([]),
    });
    await expect(attempt).rejects.toMatchObject({ code: "mcp_unreachable" });
    expect(await Bun.file(join(home.home, "mcp.json")).exists()).toBe(false);
  });
});

describe("abuse cases", () => {
  test("secret values never appear in errors", async () => {
    await secrets.set("OTHER", "another-SECRET-value");
    const attempt = prepareMcp({
      mcp,
      identity,
      secrets,
      nodeId: "n1",
      dir: home.home,
      profile: profile([
        {
          name: "x",
          transport: "stdio",
          command: "x",
          env: { A: "${secret:GITHUB_TOKEN}", B: "${secret:NOPE}" },
        },
      ]),
    });
    const error = await attempt.catch((e: Error) => e);
    expect(String(error)).not.toContain("SECRET");
  });

  test("a secret reference with path characters is refused", async () => {
    for (const ref of [
      "${secret:../../etc/passwd}",
      "${secret:a/b}",
      "${secret:}",
      "${secret:lower}",
    ]) {
      const attempt = prepareMcp({
        mcp,
        identity,
        secrets,
        nodeId: "n1",
        dir: home.home,
        profile: profile([{ name: "x", transport: "stdio", command: "x", env: { A: ref } }]),
      });
      await expect(attempt).rejects.toMatchObject({ code: "invalid_secret_ref" });
    }
  });

  test("the config file is written with mode 0600", async () => {
    const prepared = await prepareMcp({
      mcp,
      identity,
      secrets,
      nodeId: "n1",
      dir: home.home,
      profile: profile([]),
    });
    expect((await stat(prepared.configPath)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home.home, "secrets.json"))).mode & 0o777).toBe(0o600);
  });
});
