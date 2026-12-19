import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * `team enable` itself, answered at a terminal as a person does: it installs
 * bubblewrap and writes its AppArmor profile with the administrator's rights, so
 * only where the computer is thrown away after: `DEVPIT_TEST_TEAM=1`. Claude Code
 * is faked: its login is an empty file.
 */
const enabled = process.env.DEVPIT_TEST_TEAM === "1" && process.env.CI === "true";
const node = new URL("../../../dist/devpit-node-linux-x64", import.meta.url).pathname;

describe.if(enabled)("a computer given to a team by its owner", () => {
  let home: string;
  let env: Record<string, string>;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "dpn-given-"));
    const bin = join(home, "bin");
    await mkdir(bin);
    // As the real one: its login is in the folder named for it, and nowhere else is looked at.
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh
login="\${CLAUDE_SECURESTORAGE_CONFIG_DIR:-\${CLAUDE_CONFIG_DIR:-$HOME/.claude}}/.credentials.json"
case "$1 $2" in
  "--version ") echo "2.1.345 (Claude Code)";;
  "auth login") : > "$login"; echo "Logged in.";;
  "auth status") [ -f "$login" ] && echo '{"loggedIn":true}' || echo '{"loggedIn":false}';;
esac
`,
      { mode: 0o755 },
    );
    env = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      DEVPIT_NODE_HOME: join(home, "node"),
      TERM: "xterm",
    };
  });
  afterAll(() => rm(home, { recursive: true, force: true }));

  /** The command at a terminal, with yes to each question. */
  async function answered(...args: string[]) {
    let out = "";
    let seen = 0;
    const proc = Bun.spawn([node, ...args], {
      env,
      terminal: {
        cols: 120,
        rows: 40,
        data(terminal, data) {
          out += Buffer.from(data).toString();
          const asked = out.split("[y/N]").length - 1;
          for (; seen < asked; seen++) terminal.write("y\n");
        },
      },
    });
    return { code: await proc.exited, out };
  }
  async function plain(...args: string[]) {
    const proc = Bun.spawn([node, ...args], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: await proc.exited, out: out + err };
  }

  test("before, it is not a team's, and no doctor speaks of it", async () => {
    expect(existsSync("/usr/bin/bwrap")).toBe(false);
    expect((await plain("team")).code).toBe(1);
    expect((await plain("doctor")).out).not.toContain("team");
  }, 60_000);

  test("with no one to answer, nothing is installed", async () => {
    expect((await plain("team", "enable")).code).toBe(1);
    expect((await plain("team", "enable", "--yes")).code).toBe(1);
    expect(existsSync("/usr/bin/bwrap")).toBe(false);
  }, 60_000);

  test("one command tells the limits, does the administrator's step and asks for the login", async () => {
    const { code, out } = await answered("team", "enable");
    expect({ code, out }).toMatchObject({ code: 0 });
    for (const said of ["can copy", "folder is shared", "Docker", "Logged in."])
      expect(out).toContain(said);
    expect(existsSync("/usr/bin/bwrap")).toBe(true);
    expect((await plain("team", "status")).code).toBe(0);
    expect((await plain("doctor")).out).toContain("each person is kept apart");
  }, 300_000);

  test("done again, it needs neither the administrator nor the login", async () => {
    const { code, out } = await answered("team", "enable");
    expect(code).toBe(0);
    expect(out).not.toContain("administrator");
    expect(out).not.toContain("Logged in.");
  }, 60_000);

  test("a login that is gone is told, with the step that mends it", async () => {
    await rm(join(home, "node", "people", "login", ".credentials.json"));
    const { code, out } = await plain("team", "status");
    expect(code).toBe(1);
    expect(out).toContain("team enable");
  }, 60_000);
});
