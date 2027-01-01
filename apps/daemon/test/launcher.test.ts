import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandContext, createContext } from "../src/context.ts";
import { putLauncher, takeLauncher } from "../src/launcher.ts";

let home: string;
let ctx: CommandContext;
const command = ["/opt/de v'pit/devpit-node", "screen"];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "devpit-launcher-"));
  const env = { HOME: home, DEVPIT_NODE_HOME: join(home, "node"), PATH: "/usr/bin:/bin" };
  const nothing = () => {};
  ctx = await createContext(env, nothing, nothing, "prod");
});
afterEach(() => rm(home, { recursive: true, force: true }));

test("the page is among the programs of the account, and goes with the service", async () => {
  const where = { platform: "linux" as const, home };
  const entry = join(home, ".local/share/applications/devpit-agents-node.desktop");
  await putLauncher(ctx, command, where, []);
  expect(await readFile(entry, "utf8")).toContain(`Exec="/opt/de v'pit/devpit-node" "screen"`);
  await takeLauncher(ctx, where);
  expect(existsSync(entry)).toBe(false);
});

test("where the desktop app has its own entry there is no second one", async () => {
  const where = { platform: "linux" as const, home };
  const entries = join(home, "entries");
  await mkdir(entries);
  await writeFile(join(entries, "devpit-agents.desktop"), "");
  await putLauncher(ctx, command, where, [entries]);
  expect(existsSync(join(home, ".local/share/applications"))).toBe(false);
});

test("on a Mac it is an app that runs only this command", async () => {
  const where = { platform: "darwin" as const, home };
  await putLauncher(ctx, command, where);
  const app = join(home, "Applications", "devpit Agents.app");
  const script = join(app, "Contents/MacOS/open");
  expect((await stat(script)).mode & 0o111).toBe(0o111);
  expect(await readFile(script, "utf8")).toBe(
    `#!/bin/sh\nexec '/opt/de v'\\''pit/devpit-node' 'screen' >/dev/null 2>&1\n`,
  );
  await takeLauncher(ctx, where);
  expect(existsSync(app)).toBe(false);
});

test("nothing outside production", async () => {
  const dev = await createContext(
    { HOME: home, DEVPIT_NODE_HOME: join(home, "node"), PATH: "/usr/bin" },
    () => {},
    () => {},
    "dev",
  );
  await putLauncher(dev, command, { platform: "linux", home }, []);
  expect(existsSync(join(home, ".local"))).toBe(false);
});
