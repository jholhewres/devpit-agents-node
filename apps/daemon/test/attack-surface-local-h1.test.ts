import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { serveScreen } from "../src/commands/screen.ts";
import { createContext } from "../src/context.ts";
import type { Screen } from "../src/screen/server.ts";

const platform = process.platform;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-surface-local-h1-"));
});
afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  await rm(dir, { recursive: true, force: true });
});

test("surface-local-h1: the browser's command line lets another account into the page on macOS", async () => {
  // What ps shows every account: the arguments the browser is started with.
  const seen = join(dir, "argv");
  const bin = join(dir, "bin");
  for (const name of ["open", "xdg-open"]) await fakeBin(bin, name, `printf '%s' "$*" > '${seen}'`);
  const ctx = await createContext(
    { HOME: dir, DEVPIT_NODE_HOME: join(dir, "node"), PATH: `${bin}:/usr/bin:/bin` },
    () => {},
    () => {},
    "dev",
  );
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const held: { screen?: Screen } = {};
  // Every connection of this test is another account's.
  const other = async () => (process.getuid?.() ?? 0) + 1;
  const served = serveScreen(ctx, { open: true, peer: other }, (s) => {
    held.screen = s;
  });
  let entered = false;
  try {
    let argv = "";
    for (let i = 0; i < 400 && !argv; i++) {
      await Bun.sleep(5);
      argv = await Bun.file(seen)
        .text()
        .catch(() => "");
    }
    const base = `http://127.0.0.1:${held.screen?.port}`;
    const code = /#open\.([A-Za-z0-9_-]+)/.exec(argv)?.[1] ?? "";
    const got = await fetch(`${base}/api/open`, {
      method: "POST",
      body: JSON.stringify({ code }),
    });
    const token = got.ok ? ((await got.json()) as { token?: string }).token : undefined;
    const state = await fetch(`${base}/api/state`, {
      headers: { authorization: `Bearer ${token}` },
    });
    entered = state.status === 200;
  } finally {
    held.screen?.stop();
    await served;
  }
  expect(
    entered,
    "devflow-hole surface-local-h1: another account entered the page with the browser link",
  ).toBe(false);
}, 20_000);
