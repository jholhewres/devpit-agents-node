import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePrivateFile } from "../../src/files.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-replaced-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test.skipIf(process.platform !== "win32")(
  "a file is replaced though another reads it for a moment",
  async () => {
    const file = join(dir, "state.json");
    await writePrivateFile(file, "old");
    const reader = await open(file, "r");
    await writeFile(join(dir, "other"), "x");
    // What makes the wait needed.
    await expect(rename(join(dir, "other"), file)).rejects.toThrow();
    setTimeout(() => void reader.close(), 300);
    await writePrivateFile(file, "new");
    expect(await readFile(file, "utf8")).toBe("new");
    expect(await readdir(dir)).toEqual(["other", "state.json"]);
  },
);

test("one that cannot be replaced says so, and leaves no copy behind", async () => {
  const taken = join(dir, "taken");
  await writePrivateFile(join(taken, "file"), "x");
  await expect(writePrivateFile(taken, "secret")).rejects.toThrow();
  expect(await readdir(dir)).toEqual(["taken"]);
});
