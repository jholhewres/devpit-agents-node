import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { detect, parseLoggedIn } from "@devpit/node-core";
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

  test("missing binaries are reported as not installed", async () => {
    const found = await detect({ env: { PATH: join(dir.home, "empty") } });
    expect(found).toEqual({
      clis: [{ name: "claude", installed: false }],
      tmux: { installed: false },
    });
  });

  test("only the loggedIn boolean from claude auth status leaves detection", async () => {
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
    expect(parseLoggedIn("not json")).toBeUndefined();
    expect(parseLoggedIn('{"loggedIn":"yes"}')).toBeUndefined();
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
