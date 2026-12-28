import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nodePaths, saveCredentials, saveNodeKey } from "@devpit/node-core";
import { fakeBin } from "../../../packages/core/test/fake-bin.ts";
import { FakeCloud, until } from "../../../packages/core/test/fake-cloud.ts";
import { tempHome } from "../../../packages/core/test/helpers.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;

test.if(process.platform !== "win32")(
  "a node paired before Claude Code was there tells of it, and of its login, with no restart",
  async () => {
    const tmp = await tempHome("dpn-setup-");
    const home = join(tmp.home, "node");
    const bin = join(tmp.home, "bin");
    await mkdir(bin, { recursive: true });
    const cloud = new FakeCloud();
    const paths = nodePaths(home);
    await saveNodeKey(paths, { publicKey: "x", privateKeyPem: "PEM" });
    await saveCredentials(paths, {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "2026-12-20T00:00:00.000Z",
    });
    // No Claude Code of this computer's: only what is put in `bin`.
    const node = Bun.spawn([process.execPath, main, "--env", "dev", "run"], {
      env: { HOME: tmp.home, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stdout: "ignore",
      stderr: "ignore",
    });
    const claude = () =>
      cloud
        .messages("settings.state")
        .at(-1)
        ?.settings.clis.find((c) => c.name === "claude");
    try {
      await until(() => claude()?.installed === false, 20_000);
      const loggedIn = join(tmp.home, "logged-in");
      await fakeBin(
        bin,
        "claude",
        `case "$1" in
  --version) echo "2.1.353 (Claude Code)" ;;
  auth) [ -e ${loggedIn} ] && echo '{"loggedIn":true}' || echo '{"loggedIn":false}' ;;
esac`,
      );
      await until(() => claude()?.loggedIn === false, 20_000);
      const hellos = cloud.messages("hello");
      expect(hellos).toHaveLength(2);
      expect(hellos.at(-1)?.capabilities).toContain("claude");
      await writeFile(loggedIn, "");
      await until(() => claude()?.loggedIn === true, 20_000);
      expect(cloud.messages("hello")).toHaveLength(2);
    } finally {
      node.kill("SIGTERM");
      await node.exited;
      cloud.stop();
      await tmp.cleanup();
    }
  },
  70_000,
);

test.if(process.platform !== "win32")(
  "the login of each account is told as the node starts, not only at its next look",
  async () => {
    const tmp = await tempHome("dpn-logins-");
    const home = join(tmp.home, "node");
    const bin = join(tmp.home, "bin");
    const account = join(tmp.home, "account");
    await mkdir(bin, { recursive: true });
    await mkdir(account, { mode: 0o700 });
    await fakeBin(
      bin,
      "claude",
      `case "$1" in
  --version) echo "2.1.353 (Claude Code)" ;;
  auth) echo '{"loggedIn":true}' ;;
esac`,
    );
    const cloud = new FakeCloud();
    const paths = nodePaths(home);
    await saveNodeKey(paths, { publicKey: "x", privateKeyPem: "PEM" });
    await saveCredentials(paths, {
      nodeId: "n1",
      accountId: "acc1",
      token: "t".repeat(43),
      cloud: cloud.url,
      pairedAt: "2026-12-20T00:00:00.000Z",
    });
    await writeFile(paths.config, JSON.stringify({ claudeProfiles: { work: account } }), {
      mode: 0o600,
    });
    const node = Bun.spawn([process.execPath, main, "--env", "dev", "run"], {
      env: { HOME: tmp.home, DEVPIT_NODE_HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const told = () => cloud.messages("settings.state").at(-1)?.settings.cliProfiles;
      await until(() => told()?.[0]?.loggedIn === true, 20_000);
      expect(told()).toEqual([{ cli: "claude", name: "work", loggedIn: true }]);
    } finally {
      node.kill("SIGTERM");
      await node.exited;
      cloud.stop();
      await tmp.cleanup();
    }
  },
  40_000,
);
