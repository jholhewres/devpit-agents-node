import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { refusedClaude, windowsClaude } from "../../src/windows/claude.ts";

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
});
