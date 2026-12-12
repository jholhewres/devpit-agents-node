import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ownProfile } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test("surface-pairing-h5: a profile whose shell snapshots anyone can change is refused", async () => {
  if (!process.getuid) return;
  const home = await tempHome();
  try {
    const profile = join(home.home, "profile");
    const snapshots = join(profile, "shell-snapshots");
    await mkdir(profile, { mode: 0o700 });
    await mkdir(snapshots);
    await chmod(snapshots, 0o777);
    const accepted = await ownProfile(profile).then(
      () => true,
      () => false,
    );
    expect(
      accepted,
      "devflow-hole h5: a profile with world-writable shell snapshots was accepted",
    ).toBe(false);
  } finally {
    await home.cleanup();
  }
});
