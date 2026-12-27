import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowList, TerminalInputConsent } from "@devpit/node-core";
import { eventually } from "../../../packages/core/test/fake-cloud.ts";
import { createContext } from "../src/context.ts";
import { type Screen, startScreen } from "../src/screen/server.ts";
import { browse, CHROME, type Tab } from "./browser.ts";

let dir: string;
let screen: Screen | undefined;
let tab: Tab | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "devpit-keys-"));
});
afterEach(async () => {
  await tab?.close();
  screen?.stop();
  tab = screen = undefined;
  await rm(dir, { recursive: true, force: true });
});

// A value put in the field from outside would hide a key the page swallows.
test.if(CHROME !== undefined)(
  "every list of the page takes what is typed in it, key by key, and Enter adds it",
  async () => {
    const env = { HOME: dir, DEVPIT_NODE_HOME: join(dir, "node"), PATH: "/usr/bin:/bin" };
    const ctx = await createContext(
      env,
      () => {},
      () => {},
      "dev",
    );
    screen = startScreen(ctx);
    const folder = join(dir, "projects");
    await mkdir(folder);
    const page = await browse(screen.url);
    tab = page;
    await new AllowList(ctx.paths.allowlist, ctx.paths.home).setMode("list");
    let view = "go";
    for (const [tab, key, text] of [
      ["access", "folders", folder],
      ["app", "mcp.origins", "https://mcp.example.com"],
      ["app", "mcp.reads", "mcp__notes__search"],
    ] as const) {
      const opens = `document.getElementById("${view}-${tab}")`;
      await eventually(() => page.read(`!!${opens}`), 10_000);
      await page.read(`${opens}.click()`);
      view = "tab";
      const field = `document.getElementById("s-${key}")`;
      await eventually(() => page.read(`!!${field}`), 10_000);
      await page.read(`${field}.closest("details") && (${field}.closest("details").open = true)`);
      await page.read(`${field}.focus()`);
      await page.type(text);
      expect(await page.read<string>(`${field}.value`)).toBe(text);
      await page.press("Enter");
      const kept = `[...document.querySelectorAll("li")].some((item) => item.textContent.includes(${JSON.stringify(text)}))`;
      await eventually(() => page.read(kept), 10_000);
      // And Tab leaves it.
      await page.read(`${field}.focus()`);
      await page.press("Tab");
      expect(await page.read<string>("document.activeElement.id")).not.toBe(`s-${key}`);
    }
  },
  60_000,
);

test.if(CHROME !== undefined)(
  "typing from the web is turned on with one press, and the page then says it is on",
  async () => {
    const env = { HOME: dir, DEVPIT_NODE_HOME: join(dir, "node"), PATH: "/usr/bin:/bin" };
    const ctx = await createContext(
      env,
      () => {},
      () => {},
      "dev",
    );
    // Only a paired computer has the web to type from.
    await mkdir(env.DEVPIT_NODE_HOME, { recursive: true, mode: 0o700 });
    await writeFile(
      ctx.paths.credentials,
      JSON.stringify({
        nodeId: "n1",
        accountId: "acc1",
        token: "t".repeat(43),
        cloud: "ws://127.0.0.1:9",
        pairedAt: "2026-12-11T00:00:00.000Z",
      }),
      { mode: 0o600 },
    );
    screen = startScreen(ctx);
    const page = await browse(screen.url);
    tab = page;
    const button = `document.getElementById("typing-on")`;
    await eventually(() => page.read(`!!${button}`), 10_000);
    await page.read(`${button}.click()`);
    await eventually(() => page.read(`!${button}`), 10_000);
    // The same choice `devpit-node terminal input` reads.
    expect(await new TerminalInputConsent(ctx.paths.terminal).allowed()).toBe(true);
  },
  60_000,
);
