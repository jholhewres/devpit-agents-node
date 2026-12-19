import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { holdInstance, instanceAlive } from "../../src/instance.ts";

/** Holds a home as a node does, and starts what outlives it, as a session's host. */
const HOLDER = `
const { holdInstance } = await import(process.env.INSTANCE);
const held = await holdInstance(process.env.HELD_HOME);
const left = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 600000)"], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
left.unref();
console.log(typeof held, left.pid);
setTimeout(() => {}, 600000);
`;

describe.if(process.platform === "win32")("one node for each home, on Windows", () => {
  let home: string;
  beforeAll(async () => {
    home = await realpath(await mkdtemp(join(homedir(), "dpn-i-")));
  });
  afterAll(() => rm(home, { recursive: true, force: true }).catch(() => {}));

  test("a second is refused; once the first is ended by force, its place is free", async () => {
    const first = Bun.spawn([process.execPath, "-e", HOLDER], {
      env: {
        ...process.env,
        HELD_HOME: home,
        INSTANCE: new URL("../../src/instance.ts", import.meta.url).href,
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    const { value } = await first.stdout.getReader().read();
    const [held, left] = new TextDecoder().decode(value).trim().split(" ");
    try {
      expect(held).toBe("object");
      expect(await holdInstance(home)).toBe("held");
      first.kill("SIGKILL");
      await first.exited;
      console.log("its socket still answers:", await instanceAlive(join(home, "node.sock")));
      const next = await holdInstance(home);
      if (typeof next === "string") throw new Error(next);
      expect(await instanceAlive(join(home, "node.sock"))).toBe(true);
      await next.release();
    } finally {
      process.kill(Number(left), "SIGKILL");
    }
  }, 30_000);
});
