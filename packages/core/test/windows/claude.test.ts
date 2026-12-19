import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeMissing } from "../../src/claude/missing.ts";
import { detectClaude } from "../../src/detect.ts";
import {
  launcherOfClaude,
  namedClaude,
  refusedClaude,
  windowsClaude,
} from "../../src/windows/claude.ts";
import { runnable } from "../../src/windows/programs.ts";

/** The account's own Claude Code would be found first: these look only where none of it is. */
const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function put(path: string, size = 2 * 1024 * 1024): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(size));
  return path;
}
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "dpn-claude-"));
  made.push(dir);
  return dir;
};
const npm = ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"];

describe.if(process.platform === "win32")("finding Claude Code on Windows", () => {
  test("on PATH, first", () => {
    const dir = folder();
    const path = put(join(dir, "claude.exe"));
    expect(windowsClaude({ Path: dir })).toBe(path);
  });

  test("npm's, by the folder its script is in", () => {
    const dir = folder();
    const path = put(join(dir, ...npm));
    writeFileSync(join(dir, "claude.cmd"), "");
    expect([path, windowsClaude({})]).toContain(windowsClaude({ Path: dir }));
    expect(windowsClaude({ Path: dir })).toBeDefined();
  });

  const other = process.env.DPN_OTHER;
  test.if(other !== undefined)(
    "abuse case: one in a folder another account writes in is not run",
    () => {
      const dir = folder();
      const path = put(join(dir, "claude.exe"));
      const given = Bun.spawnSync(["icacls.exe", dir, "/grant", `${other}:(OI)(CI)M`]);
      expect(given.exitCode).toBe(0);
      // With no other of its own account, it is said where the refused one is.
      const alone = { Path: dir, USERPROFILE: folder() };
      expect(windowsClaude(alone)).toBeUndefined();
      expect(refusedClaude(alone)).toBe(path);
      // Nor does it hide the account's own.
      const own = put(join(alone.USERPROFILE, ".local", "bin", "claude.exe"));
      expect(windowsClaude(alone)).toBe(own);
    },
  );

  test("npm's text in place of a program it could not bring is not one", () => {
    const dir = folder();
    const path = put(join(dir, ...npm), 500);
    expect(windowsClaude({ Path: dir })).not.toBe(path);
  });

  test("npm's script runs the program of its package, when the operator named the script", () => {
    const dir = folder();
    const script = join(dir, "claude.cmd");
    writeFileSync(script, "");
    expect(namedClaude(script)).toBeUndefined();
    expect(() => runnable([script])).toThrow("is a script, which the node does not run");
    const path = put(join(dir, ...npm));
    expect(namedClaude(script)).toBe(path);
  });

  test("with none at all, the operator is told what to install", () => {
    const told = claudeMissing("this computer", { Path: folder(), USERPROFILE: folder() });
    expect(told).toStartWith("Claude Code was not found on this computer");
    expect(told).toContain("irm https://claude.ai/install.ps1 | iex");
  });

  test.each([
    ["a script alone", "claude.cmd", 100],
    ["a small program that starts another", "claude.exe", 100_000],
  ])("%s is not run, and the operator is told what to install", async (_, name, size) => {
    const dir = folder();
    const launcher = put(join(dir, name), size);
    const env = { Path: dir, USERPROFILE: folder() };
    expect(windowsClaude(env)).toBeUndefined();
    expect(launcherOfClaude(env)).toBe(launcher);
    expect((await detectClaude({ env })).installed).toBe(false);
    const told = claudeMissing("this computer", env);
    expect(told).toStartWith(`${launcher} only launches Claude Code`);
    expect(told).toContain("irm https://claude.ai/install.ps1 | iex");
    // Once the program is there, nothing is said of the launcher.
    const own = put(join(env.USERPROFILE, ".local", "bin", "claude.exe"));
    expect(windowsClaude(env)).toBe(own);
    expect(launcherOfClaude(env)).toBeUndefined();
  });
});
