import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { detect, parseStatus } from "@devpit/node-core";
import { fakeBin } from "./fake-bin.ts";
import { tempHome } from "./helpers.ts";

const STATUS = JSON.stringify({
  loggedIn: true,
  authMethod: "claude.ai",
  email: "someone@example.com",
  orgId: "org-123",
  orgName: "Example Org",
  subscriptionType: "max",
});

let dir: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  dir = await tempHome("devpit-detect-");
});
afterEach(() => dir.cleanup());

async function fakeTools(status = STATUS) {
  const bin = join(dir.home, "bin");
  await fakeBin(
    bin,
    "claude",
    `case "$1 $2" in
  "--version ") echo "2.1.345 (Claude Code)";;
  "auth status") cat <<'JSON'
${status}
JSON
;;
  *) exit 1;;
esac`,
  );
  await fakeBin(bin, "tmux", `[ "$1" = "-V" ] && echo "tmux 3.4"`);
  return { PATH: `${bin}:/usr/bin:/bin` };
}

describe("detection", () => {
  test("a version the wire would refuse is left out, so settings.state still goes", async () => {
    const bin = join(dir.home, "bin");
    await fakeBin(bin, "claude", `[ "$1" = "--version" ] && echo "2.1.0-${"a".repeat(100)}"`);
    await fakeBin(bin, "tmux", `[ "$1" = "-V" ] && echo "tmux 3.4-${"b".repeat(100)}"`);
    const found = await detect({ env: { PATH: `${bin}:/usr/bin:/bin` } });
    expect(found.clis[0]?.version).toBeUndefined();
    expect(found.clis[0]?.path).toBe(join(bin, "claude"));
    expect(found.clis[0]?.installed).toBe(true);
    expect(found.tmux).toEqual({ installed: true });
  });

  test("with fake claude/tmux binaries, detection reports versions and loggedIn", async () => {
    const env = await fakeTools();
    const found = await detect({ env });
    expect(found.tmux).toEqual({ installed: true, version: "3.4" });
    expect(found.clis).toEqual([
      {
        name: "claude",
        installed: true,
        path: join(dir.home, "bin", "claude"),
        version: "2.1.345",
        loggedIn: true,
      },
    ]);
  });

  test("Codex counts as logged in only with a key kept here, and has an engine only when new enough", async () => {
    const env = await fakeTools();
    const path = join(dir.home, "bin", "codex");
    const look = async (version: string, key: boolean) => {
      const log = join(dir.home, "asked");
      await fakeBin(
        join(dir.home, "bin"),
        "codex",
        `echo "$*" >> ${log}; echo "codex-cli ${version}"`,
      );
      const { clis } = await detect({ env, codexKey: async () => key });
      // Never its own login.
      expect(new Set((await Bun.file(log).text()).trim().split("\n"))).toEqual(
        new Set(["--version"]),
      );
      return clis[1];
    };
    const engine = { nanobots: true, sessions: false, effort: false, cliServers: false };
    const found = { name: "codex" as const, installed: true, path };
    expect(await look("0.177.4", true)).toEqual({
      ...found,
      version: "0.177.4",
      loggedIn: true,
      engine,
    });
    expect(await look("0.177.4", false)).toMatchObject({ loggedIn: false, engine });
    expect(await look("0.176.9", true)).toEqual({ ...found, version: "0.176.9", loggedIn: true });
  });

  test("it searches the web only when its login is with Anthropic itself", async () => {
    for (const [apiProvider, searches] of [
      ["firstParty", true],
      ["bedrock", false],
      [undefined, false],
    ] as const) {
      const env = await fakeTools(JSON.stringify({ loggedIn: true, apiProvider }));
      expect((await detect({ env })).searchesWeb).toBe(searches);
    }
  });

  test("missing binaries are reported as not installed", async () => {
    const found = await detect({ env: { PATH: join(dir.home, "empty") } });
    expect(found).toEqual({
      clis: [{ name: "claude", installed: false }],
      tmux: { installed: false },
      searchesWeb: false,
    });
  });

  test("only whether it is logged in, and to whom, is read from claude auth status", async () => {
    const env = await fakeTools(JSON.stringify({ loggedIn: false, email: "x@y.z" }));
    const [claude] = (await detect({ env })).clis;
    expect(claude?.loggedIn).toBe(false);
    expect(Object.keys(claude ?? {}).sort()).toEqual([
      "installed",
      "loggedIn",
      "name",
      "path",
      "version",
    ]);
    for (const said of ["not json", "null", "[]", "3"]) expect(parseStatus(said)).toEqual({});
    expect(parseStatus('{"loggedIn":"yes","apiProvider":1}')).toEqual({});
  });
});

describe("abuse cases", () => {
  test("account fields in claude auth status output (email, org) are never stored or sent", async () => {
    const env = await fakeTools();
    const found = JSON.stringify(await detect({ env }));
    for (const leaked of ["someone@example.com", "org-123", "Example Org", "max", "claude.ai"]) {
      expect(found).not.toContain(leaked);
    }
  });
});
