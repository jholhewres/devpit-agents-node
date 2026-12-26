import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tmux } from "@devpit/node-core";
import { tempHome } from "./helpers.ts";

const root = new URL("../../../", import.meta.url).pathname;
const folder = `tmux-${process.getuid?.()}`;
/** Where tmux keeps the person's own servers. */
const shared = join("/tmp", folder);

test.if(Bun.which("tmux") !== null)(
  "a server the tests start has its socket in the suite's folder, not beside the person's",
  async () => {
    const own = process.env.TMUX_TMPDIR ?? "";
    expect(own).toStartWith(join(tmpdir(), "dpn-tmux-"));
    const { home, cleanup } = await tempHome();
    const socket = `own-${process.pid}`;
    const tmux = new Tmux(socket, join(home, "tmux.conf"));
    try {
      await tmux.newSession({ name: "dp-own", cwd: home, env: {}, command: ["sleep", "60"] });
      expect(existsSync(join(own, folder, socket))).toBe(true);
      expect(existsSync(shared) ? readdirSync(shared) : []).not.toContain(socket);
    } finally {
      Bun.spawnSync(["tmux", "-L", socket, "kill-server"]);
      await cleanup();
    }
  },
);

test("the tests take that folder from wherever they are started", async () => {
  for (const from of [".", "packages/core", "apps/daemon"]) {
    const text = await Bun.file(join(root, from, "bunfig.toml")).text();
    const { test: settings } = Bun.TOML.parse(text) as { test: { preload: string[] } };
    expect(settings.preload.map((file) => join(root, from, file))).toEqual([
      join(root, "packages/core/test/own-tmux.ts"),
    ]);
  }
});
