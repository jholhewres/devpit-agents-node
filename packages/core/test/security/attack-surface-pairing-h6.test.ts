import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  nodePaths,
  SettingsStore,
  saveCredentials,
  unpair,
  writePrivateFile,
} from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("surface-pairing-h6: one cloud's settings version does not lock out the next pairing", async () => {
  const home = await tempHome();
  try {
    const paths = nodePaths(join(home.home, "node"));
    await saveCredentials(paths, {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: "ws://127.0.0.1:8787/node",
      pairedAt: "2026-12-12T00:00:00.000Z",
    });
    const first = new SettingsStore(paths.settings, "n1");
    await first.load();
    await first
      .apply({ version: Number.MAX_SAFE_INTEGER, settings: { limits: { maxSessions: 1 } } })
      .catch(() => false);
    const answer = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
    await unpair({ paths, fetch: answer });
    const next = new SettingsStore(paths.settings, "n2");
    await next.load();
    const applied = await next.apply({ version: 1, settings: { limits: { maxSessions: 4 } } });
    expect(
      applied,
      "devflow-hole h6: the old cloud's version still blocks the next account's settings",
    ).toBe(true);
  } finally {
    await home.cleanup();
  }
});

test("surface-pairing-h6: nor does a file from before 0.3.1, which names no pairing", async () => {
  const home = await tempHome();
  try {
    const { settings } = nodePaths(join(home.home, "node"));
    const old = { version: Number.MAX_SAFE_INTEGER, name: "studio", limits: { maxSessions: 1 } };
    await writePrivateFile(settings, JSON.stringify(old));
    // Updated without pairing again: it is this pairing's.
    const updated = new SettingsStore(settings, "n1");
    await updated.load();
    expect(updated.version).toBe(old.version);
    await writePrivateFile(settings, JSON.stringify(old));
    await new SettingsStore(settings, "n2").begin();
    const next = new SettingsStore(settings, "n2");
    await next.load();
    expect([next.version, next.name, next.limits.maxSessions]).toEqual([0, "studio", 8]);
  } finally {
    await home.cleanup();
  }
});
