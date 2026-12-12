import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { SettingsStore } from "@devpit/node-core";
import { nodeSettings } from "@devpit/protocol";
import { tempHome } from "../helpers.ts";

let dir: Awaited<ReturnType<typeof tempHome>>;
beforeEach(async () => {
  dir = await tempHome("devpit-h4-");
});
afterEach(() => dir.cleanup());

test("devflow h4: the settings file never holds a name settings.state cannot carry", async () => {
  const store = new SettingsStore(join(dir.home, "settings.json"), "n1");
  await store.load();
  let saved = true;
  try {
    // U+202E (right-to-left override): accepted by the stored schema, refused by the wire's name(64).
    await store.begin("desk\u202Egnp");
  } catch {
    saved = false;
  }
  const snapshot = store.snapshot({
    defaultName: "studio",
    os: "linux",
    arch: "x64",
    nodeVersion: "0.1.0",
    detected: { clis: [], tmux: { installed: false } },
    folders: [],
  });
  const sendable = nodeSettings.safeParse(snapshot).success;
  expect(
    !saved || sendable ? "safe" : "devflow-hole h4: stored a name settings.state cannot carry",
  ).toBe("safe");
});
