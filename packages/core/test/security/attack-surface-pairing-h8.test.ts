import { expect, test } from "bun:test";
import { chmod, stat } from "node:fs/promises";
import { loadCredentials, nodePaths, saveCredentials } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("surface-pairing-h8: a token file other accounts can read is not used as it is", async () => {
  if (!process.getuid) return;
  const home = await tempHome();
  try {
    const paths = nodePaths(home.home);
    await saveCredentials(paths, {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: "ws://127.0.0.1:8787/node",
      pairedAt: "2026-12-12T00:00:00.000Z",
    });
    await chmod(paths.home, 0o755);
    await chmod(paths.credentials, 0o644);
    const used = await loadCredentials(paths).then(
      () => true,
      () => false,
    );
    const exposed = ((await stat(paths.credentials)).mode & 0o044) !== 0;
    expect(
      used && exposed,
      "devflow-hole h8: a token readable by every account was used silently",
    ).toBe(false);
  } finally {
    await home.cleanup();
  }
});
