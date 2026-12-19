import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempHome } from "./helpers.ts";

const NINE_P = 0x01021997;
const EXT4 = 0xef53;
let home: Awaited<ReturnType<typeof tempHome>>;
let folder: string;

beforeEach(async () => {
  home = await tempHome("dpn-short-");
  folder = await realpath(home.home);
  await mkdir(join(folder, "secrets"));
  for (const name of [".env", "secrets/prod.yml", "notes-of-mine.md", "draft~1.md", "a.md"])
    await writeFile(join(folder, name), "x\n");
});
afterEach(() => home.cleanup());

function on(type: number, ...more: string[]) {
  const ran = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "short-names-disk.ts"),
    folder,
    String(type),
    ...more,
  ]);
  if (!ran.success) throw new Error(ran.stderr.toString());
  return JSON.parse(ran.stdout.toString()) as { said: Record<string, string>; real?: string };
}

test("abuse case: on a Windows disk a secret is known by its short name, and nothing else is asked about", () => {
  expect(on(NINE_P)).toEqual({
    said: {
      ".env": "secret",
      "ENV~1": "secret",
      "SECRET~1/prod.yml": "secret",
      "NOTES~1.MD": "unasked",
      "draft~1.md": "unasked",
      "a.md": "unasked",
    },
    real: "/secrets/prod.yml",
  });
});

test("a short name whose file cannot be told is asked about; one the folder lists is not", () => {
  expect(on(NINE_P, "lost").said).toEqual({
    ".env": "secret",
    "ENV~1": "outside_folder",
    "SECRET~1/prod.yml": "outside_folder",
    "NOTES~1.MD": "outside_folder",
    "draft~1.md": "unasked",
    "a.md": "unasked",
  });
});

test("on any other disk nothing is looked for", () => {
  expect(on(EXT4)).toMatchObject({
    said: { "draft~1.md": "unasked", "NOTES~1.MD": "unasked" },
    real: "/SECRET~1/prod.yml",
  });
});
