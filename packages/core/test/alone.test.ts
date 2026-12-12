import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { alone, writePrivateFile } from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

let home: Awaited<ReturnType<typeof tempHome>>;
let path: string;
beforeEach(async () => {
  home = await tempHome();
  path = join(home.home, "count.json");
  await writePrivateFile(path, "0");
});
afterEach(() => home.cleanup());

const count = async () => Number(await Bun.file(path).text());
const more = () =>
  alone(path, async () => {
    const seen = await count();
    await Bun.sleep(1);
    await writePrivateFile(path, String(seen + 1));
  });

/** Another process of the node, at the same file. */
const process = (work: string) =>
  Bun.spawn(
    [
      Bun.argv[0] as string,
      "-e",
      `const { alone, writePrivateFile } = await import(${JSON.stringify(import.meta.resolve("@devpit/node-core"))});
       const path = ${JSON.stringify(path)}; ${work}`,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );

test("no process undoes what another wrote meanwhile, nor two parts of one", async () => {
  const others = [1, 2, 3].map(() =>
    process(
      `for (let i = 0; i < 20; i++) await alone(path, async () => {
         const seen = Number(await Bun.file(path).text());
         await Bun.sleep(1);
         await writePrivateFile(path, String(seen + 1));
       });`,
    ),
  );
  await Promise.all(Array.from({ length: 20 }, more));
  expect(await Promise.all(others.map((p) => p.exited))).toEqual([0, 0, 0]);
  expect(await count()).toBe(80);
}, 60_000);

test("a process killed while it holds the file leaves it free at once", async () => {
  const holder = process(
    `await alone(path, async () => { console.log("held"); await Bun.sleep(60_000); });`,
  );
  for await (const _ of holder.stdout) break;
  const from = performance.now();
  const next = more();
  await Bun.sleep(200);
  expect(await count()).toBe(0);
  holder.kill("SIGKILL");
  await next;
  expect(await count()).toBe(1);
  expect(performance.now() - from).toBeLessThan(5000);
}, 60_000);

test("what fails while it holds the file lets go of it", async () => {
  await expect(
    alone(path, async () => {
      throw new Error("no");
    }),
  ).rejects.toThrow("no");
  await more();
  expect(await count()).toBe(1);
});
