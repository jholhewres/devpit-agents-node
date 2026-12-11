import { expect, test } from "bun:test";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { AllowList } from "@devpit/node-core";
import { until } from "../fake-cloud.ts";
import { tempHome } from "../helpers.ts";

test("devflow h9: one failed change callback does not freeze later reloads", async () => {
  const tmp = await tempHome("devpit-h9-");
  const swallow = () => {};
  process.on("unhandledRejection", swallow);
  try {
    const root = await realpath(tmp.home);
    const nodeHome = join(root, "node-home");
    const a = join(root, "work", "a");
    const b = join(root, "work", "b");
    const c = join(root, "work", "c");
    for (const dir of [nodeHome, a, b, c]) await mkdir(dir, { recursive: true });
    const make = () =>
      new AllowList(join(nodeHome, "allowlist.json"), nodeHome, join(root, "user-home"));
    const list = make();
    for (const dir of [a, b, c]) await list.add(dir);
    let calls = 0;
    const stop = list.watch(
      () => {
        calls++;
        if (calls === 1) throw new Error("change callback failed once");
      },
      () => {},
      { events: false, pollMs: 50 },
    );
    try {
      await make().remove(b);
      await until(() => calls >= 1, 3000);
      await make().remove(c);
      const end = Date.now() + 2000;
      while (list.list().includes(c) && Date.now() < end) await Bun.sleep(25);
      expect(
        list.list().includes(c)
          ? "devflow-hole h9: a removed folder stayed allowed after one failed reload"
          : "reloaded",
      ).toBe("reloaded");
    } finally {
      stop();
    }
  } finally {
    process.off("unhandledRejection", swallow);
    await tmp.cleanup();
  }
});
