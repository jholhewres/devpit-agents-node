import { expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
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

test("surface-pairing-h5: so is one with a single snapshot anyone can change", async () => {
  if (!process.getuid) return;
  const home = await tempHome();
  try {
    const profile = join(home.home, "profile");
    const snapshots = join(profile, "shell-snapshots");
    const snapshot = join(snapshots, "snapshot-zsh-1.sh");
    await mkdir(snapshots, { recursive: true, mode: 0o755 });
    await writeFile(snapshot, "");
    expect(await ownProfile(profile)).toBe(true);
    await chmod(snapshot, 0o666);
    await expect(ownProfile(profile)).rejects.toThrow(snapshot);
  } finally {
    await home.cleanup();
  }
});
