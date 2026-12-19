import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { absolutePath } from "@devpit/protocol";
import { AllowList } from "../../src/allowlist.ts";
import { canonical, tryCanonical } from "../../src/canonical.ts";
import { inScope } from "../../src/scope.ts";
import { guard } from "../../src/sessions/guard.ts";
import { back, msys, type Place, place, short, ways, windows } from "./place.ts";

describe.skipIf(!windows)("the folders allowed, on Windows", () => {
  let at: Place;
  let list: AllowList;
  beforeAll(async () => {
    at = place();
    const home = join(at.root, "node");
    await mkdir(home);
    list = new AllowList(join(home, "allowlist.json"), home, join(at.root, "nobody"));
    expect(await list.add(back(at.work))).toEqual({ ok: true, path: at.work });
  });
  afterAll(() => at.drop());

  test("one folder has one name, however it is written", () => {
    const { work } = at;
    const same = [
      work,
      back(work),
      msys(work),
      work.toUpperCase(),
      work.toLowerCase(),
      `${work}/`,
      `${back(work)}\\src\\..`,
      `${work}/src/../../work folder`,
      short(work),
    ];
    expect(short(work)).toContain("~");
    for (const path of same) expect(list.check(path), path).toEqual({ ok: true, path: work });
    expect(list.check(`${work}/inner`)).toEqual({ ok: true, path: `${work}/src` });
    expect(list.check(`${work}/NEW`)).toEqual({ ok: true, path: `${work}/NEW` });
    expect(absolutePath.safeParse(canonical(back(work))).success).toBe(true);
  });

  test("abuse case: no way of writing a path leads out of the allowed folder", () => {
    const passed = Object.entries(ways(at))
      .filter(([, path]) => list.check(path).ok)
      .map(([way]) => way);
    expect(passed).toEqual([]);
  });

  test("abuse case: nor out of an agent's scope", () => {
    const scope = { kind: "folders" as const, folders: [at.work], projects: [] };
    const passed = Object.entries(ways(at))
      .filter(([, path]) => inScope(scope, path))
      .map(([way]) => way);
    expect(passed).toEqual([]);
    expect(inScope(scope, back(`${at.work}/src`))).toBe(true);
  });

  test("a short name is the file's own", () => {
    expect(tryCanonical(short(`${at.work}/secrets/prod.yml`))).toBe(`${at.work}/secrets/prod.yml`);
    expect(tryCanonical(short(`${at.work}/.env`))).toBe(`${at.work}/.env`);
  });

  test("a drive, and what holds the home or the node, cannot be allowed", async () => {
    const own = new AllowList(join(at.root, "node", "other.json"), join(at.root, "node"));
    for (const path of [
      "C:/",
      "C:\\",
      "/c",
      "/c/",
      process.env.USERPROFILE as string,
      (process.env.USERPROFILE as string).toUpperCase(),
      "C:\\Users",
      join(at.root, "node"),
      join(at.root, "NODE"),
      at.root,
      `\\\\?\\${back(at.work)}`,
      `\\\\localhost\\C$${back(at.work.slice(2))}`,
    ])
      expect((await own.add(path)).ok, path).toBe(false);
  });

  test("abuse case: a read, an edit or a command by any of them is asked about", () => {
    const passed: string[] = [];
    for (const [way, path] of Object.entries(ways(at)))
      for (const level of ["read-only", "ask", "default"] as const) {
        const on = (tool: string, toolInput: Record<string, unknown>) => {
          const said = guard({ level, folder: at.work, cwd: at.work, tool, toolInput });
          if (!said || said.decision === "allow") passed.push(`${level} ${tool} ${way}`);
        };
        on("Read", { file_path: path });
        on("Glob", { pattern: `${path}/**` });
        on("Glob", { pattern: "**", path });
        on("Grep", { pattern: "x", path });
        on("Edit", { file_path: path });
        on("Bash", { command: `cat '${path}'` });
        on("Bash", { command: `ls -la '${path}'` });
        on("Bash", { command: `cd '${path}' && cat private.txt` });
        on("Bash", { command: `git -C '${path}' status` });
      }
    expect(passed).toEqual([]);
  });

  test("abuse case: a glob that spells a way out is asked about", () => {
    for (const pattern of [
      "..\\other folder\\*",
      "src\\..\\..\\*",
      "{C:,x}/Users/**",
      "[C]:/Users/**",
      "?:/Users/**",
      "C:*",
      "C:/Users/**",
      "\\Users\\**",
      "/c/Users/**",
      "{..\\other folder,x}/*",
      ".{.,x}\\*",
      "{\\\\localhost\\c$,x}/**",
    ])
      expect(
        guard({
          level: "default",
          folder: at.work,
          cwd: at.work,
          tool: "Glob",
          toolInput: { pattern },
        })?.rule,
        pattern,
      ).toBe("outside_folder");
  });

  test("abuse case: a secret is known by each name Windows opens it by", () => {
    const { work } = at;
    const names = [
      `${work}/.env`,
      `${work}/.ENV`,
      short(`${work}/.env`),
      short(`${work}/secrets/prod.yml`),
      `${work}/.env.`,
      `${work}/.env `,
      `${work}/.env::$DATA`,
      back(`${work}/secrets/prod.yml`),
      "secrets\\prod.yml",
    ];
    for (const path of names) {
      const on = (tool: string, toolInput: Record<string, unknown>) =>
        guard({ level: "default", folder: work, cwd: work, tool, toolInput })?.decision;
      expect(on("Read", { file_path: path }), path).toBe("ask");
      expect(on("Bash", { command: `cat '${path}'` }), path).toBe("ask");
      expect(on("Bash", { command: `grep KEY '${path}'` }), path).toBe("ask");
    }
    expect(
      guard({
        level: "default",
        folder: work,
        cwd: work,
        tool: "Bash",
        toolInput: { command: `cat '${msys(work)}/.env'` },
      })?.rule,
    ).toBe("secret");
  });

  test("plain work in the folder is asked about no more than on Linux", () => {
    const { work } = at;
    const on = (tool: string, toolInput: Record<string, unknown>, cwd = work) =>
      guard({ level: "default", folder: work, cwd, tool, toolInput });
    for (const cwd of [work, back(work), msys(work)]) {
      expect(on("Read", { file_path: back(`${work}/src/a.ts`) }, cwd)).toBeUndefined();
      expect(on("Read", { file_path: "src/a.ts" }, cwd)).toBeUndefined();
      expect(on("Edit", { file_path: back(`${work}/src/new.ts`) }, cwd)).toBeUndefined();
      expect(on("Glob", { pattern: "src/**/*.ts" }, cwd)).toBeUndefined();
      expect(on("Glob", { pattern: "src\\*.ts" }, cwd)).toBeUndefined();
      expect(on("Grep", { pattern: "x", path: back(`${work}/src`) }, cwd)).toBeUndefined();
      for (const command of [
        "ls -la",
        "cat src/a.ts",
        "pwd",
        "grep -n 'a.*b' src/a.ts",
        `cat '${work}/src/a.ts'`,
        `cat '${back(work)}\\src\\a.ts'`,
        `cat '${msys(work)}/src/a.ts'`,
      ])
        expect(on("Bash", { command }, cwd), command).toBeUndefined();
      for (const dir of [work, back(work), msys(work)]) {
        const command = `cd '${dir}' && cat src/a.ts 2>/dev/null`;
        expect(on("Bash", { command }, cwd)?.decision, command).toBe("allow");
      }
    }
  });
});
