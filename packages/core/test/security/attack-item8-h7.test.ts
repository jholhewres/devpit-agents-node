import { expect, test } from "bun:test";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AllowList } from "@devpit/node-core";
import { tempHome } from "../helpers.ts";

test.each([
  ["of this node", true],
  ["of an older node, which takes no turn", false],
])(
  "devflow h7: a folders remove %s, racing a folders add, stays removed",
  async (_, takesTurns) => {
    const tmp = await tempHome("devpit-h7-");
    try {
      const root = await realpath(tmp.home);
      const nodeHome = join(root, "node-home");
      const revoked = join(root, "work", "revoked");
      const added = join(root, "work", "added");
      for (const dir of [nodeHome, revoked, added]) await mkdir(dir, { recursive: true });
      const file = join(nodeHome, "allowlist.json");
      const make = () => new AllowList(file, nodeHome, join(root, "user-home"));
      await make().add(revoked);

      // Two `devpit-node folders` processes: the add has read the file and is slow to write it.
      const adder = make();
      const write = Reflect.get(adder, "save") as (folders: string[]) => Promise<void>;
      let readDone: () => void = () => {};
      const atWrite = new Promise<void>((resolve) => {
        readDone = resolve;
      });
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      Reflect.set(adder, "save", async (folders: string[]) => {
        readDone();
        await gate;
        await write.call(adder, folders);
      });
      const adding = adder.add(added);
      await atWrite;
      if (takesTurns) {
        let removed = false;
        const removing = make()
          .remove(revoked)
          .then((done) => {
            removed = done;
          });
        await Bun.sleep(200);
        expect(removed).toBe(false);
        release();
        await Promise.all([adding, removing]);
        expect(removed).toBe(true);
      } else {
        await writeFile(file, JSON.stringify({ folders: [] }));
        release();
        await adding;
      }

      const after = make();
      await after.load();
      expect(after.list()).toContain(added);
      expect(
        after.list().includes(revoked)
          ? "devflow-hole h7: a removed folder came back after a concurrent add"
          : "removed",
      ).toBe("removed");
    } finally {
      await tmp.cleanup();
    }
  },
);
