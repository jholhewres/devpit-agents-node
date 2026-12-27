import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_MODE,
  PermissionError,
  PermissionPolicy,
  permissionModes,
} from "../src/sessions/permissions.ts";

const ALL = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"];
const HELP = `  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: "acceptEdits", "auto",
                                        "bypassPermissions", "manual",
                                        "dontAsk", "plan")
  --plugin-dir <path>                   Load plugins from a directory (choices: "x")`;

let dir: string;
let policy: PermissionPolicy;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "perm-"));
  policy = new PermissionPolicy(join(dir, "permissions.json"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e) => (e instanceof PermissionError ? e.code : String(e)),
  );

describe("permission levels", () => {
  test("each level maps to the CLI's own permission mode", () => {
    expect(CLI_MODE).toEqual({
      "read-only": "manual",
      ask: "manual",
      default: "acceptEdits",
      auto: "auto",
      full: "bypassPermissions",
    });
  });

  test("the node's default and ceiling are both default until the operator changes them", async () => {
    expect(await policy.get()).toEqual({ default: "default", ceiling: "default" });
    expect(await policy.resolve(undefined, ALL)).toBe("default");
    expect(await policy.resolve("read-only", ALL)).toBe("ask");
    expect(await policy.resolve("ask", ALL)).toBe("ask");
  });

  test("the operator's levels are kept 0600 and a session with no level gets the default", async () => {
    await policy.set({ default: "auto", ceiling: "full" });
    expect((await stat(join(dir, "permissions.json"))).mode & 0o777).toBe(0o600);
    expect(await policy.resolve(undefined, ALL)).toBe("auto");
    expect(await policy.resolve("full", ALL)).toBe("full");
  });

  test("abuse case: a level above the ceiling is refused, never lowered", async () => {
    expect(await refusal(policy.resolve("auto", ALL))).toBe("permission_mode_refused");
    expect(await refusal(policy.resolve("full", ALL))).toBe("permission_mode_refused");
    await policy.set({ default: "ask", ceiling: "ask" });
    expect(await refusal(policy.resolve("default", ALL))).toBe("permission_mode_refused");
  });

  test("a level kept as read-only asks, and its person is to choose another", async () => {
    expect(await policy.outdated()).toBe(false);
    await writeFile(
      join(dir, "permissions.json"),
      JSON.stringify({ default: "read-only", ceiling: "read-only" }),
      { mode: 0o600 },
    );
    expect(await policy.get()).toEqual({ default: "ask", ceiling: "ask" });
    expect(await policy.outdated()).toBe(true);
    await policy.set({ default: "full", ceiling: "full" });
    expect(await policy.outdated()).toBe(false);
  });

  test("abuse case: a default above the ceiling is refused when set", async () => {
    expect(await refusal(policy.set({ default: "full", ceiling: "auto" }))).toBe(
      "permission_mode_refused",
    );
    expect(await policy.get()).toEqual({ default: "default", ceiling: "default" });
  });

  test("abuse case: a level whose mode the installed CLI does not list is refused", async () => {
    await policy.set({ default: "default", ceiling: "full" });
    expect(await refusal(policy.resolve("auto", ["acceptEdits", "plan"]))).toBe(
      "permission_mode_unsupported",
    );
  });

  test("abuse case: a file the operator did not write as levels is read as the careful setting", async () => {
    await writeFile(join(dir, "permissions.json"), '{"default":"full","ceiling":"root"}');
    expect(await policy.get()).toEqual({ default: "default", ceiling: "default" });
    await writeFile(join(dir, "permissions.json"), "not json");
    expect(await refusal(policy.resolve("full", ALL))).toBe("permission_mode_refused");
  });

  test("the modes come from the CLI's help; with none listed, only acceptEdits", () => {
    expect(permissionModes(HELP)).toEqual(ALL);
    expect(permissionModes("Usage: claude [options]")).toEqual(["acceptEdits"]);
    expect(permissionModes("")).toEqual(["acceptEdits"]);
  });
});
