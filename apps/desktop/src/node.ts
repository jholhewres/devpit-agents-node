import { existsSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { defaultHome, nodeEnv, nodePaths } from "../../../packages/core/src/paths.ts";

type Env = Record<string, string | undefined>;

/** What `devpit-node status --json` says, as far as the app shows it. */
export type Status = {
  paired: boolean;
  running: boolean;
  connected: boolean;
  sessions?: number;
  /** Undefined with no service of this account. */
  autostart?: boolean;
};
const NOTHING: Status = { paired: false, running: false, connected: false };

export type Page = { url: string; close(): void };

const PAGE_MS = 20_000;

/** The node of this computer, asked only through its own command. */
export class LocalNode {
  constructor(private readonly env: Env = process.env) {}

  /** Where the installer puts it first: a desktop's own PATH seldom has that folder. */
  binary(): string | undefined {
    const own = join(this.env.HOME || homedir(), ".local", "bin", "devpit-node");
    if (existsSync(own)) return own;
    return Bun.which("devpit-node", { PATH: this.env.PATH ?? "" }) ?? undefined;
  }

  async run(...args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
    const binary = this.binary();
    if (!binary) return { ok: false, out: "", err: "" };
    const ran = Bun.spawn([binary, ...args], {
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(ran.stdout).text(),
      new Response(ran.stderr).text(),
      ran.exited,
    ]);
    return { ok: code === 0, out, err: err.trim() };
  }

  async status(): Promise<Status> {
    try {
      // It ends with 1 when the node is not paired, and tells all the same.
      return { ...NOTHING, ...(JSON.parse((await this.run("status", "--json")).out) as Status) };
    } catch {
      return NOTHING;
    }
  }

  /**
   * The node's own page, served for this window alone: it ends with it.
   * `approve` is told where a pairing's code is approved, once there is one.
   */
  async openPage(approve: (url: string) => void = () => {}): Promise<Page> {
    const binary = this.binary();
    if (!binary) throw new Error("devpit-node is not installed");
    const ran = Bun.spawn([binary, "screen"], {
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const late = setTimeout(() => ran.kill(), PAGE_MS);
    const page = Promise.withResolvers<Page>();
    const read = async () => {
      const decoder = new TextDecoder();
      let left = "";
      for await (const chunk of ran.stdout) {
        const lines = (left + decoder.decode(chunk, { stream: true })).split("\n");
        left = lines.pop() ?? "";
        for (const line of lines) {
          const url = /http:\/\/127\.0\.0\.1:\d+\/#[\w-]+$/.exec(line)?.[0];
          if (url) page.resolve({ url, close: () => ran.kill() });
          const link = /^To pair, approve the code \S+ at (\S+)$/.exec(line)?.[1];
          if (link) approve(link);
        }
      }
    };
    const ended = () => page.reject(new Error("The node's page did not open"));
    void read().then(ended, ended);
    return page.promise.finally(() => clearTimeout(late));
  }

  /** Calls `changed` when the node's state or pairing is written; false while it has no home. */
  watch(changed: () => void): boolean {
    const home = defaultHome(this.env, nodeEnv(this.env.DEVPIT_AGENTS_ENV));
    if (!existsSync(home)) return false;
    const { state, credentials } = nodePaths(home);
    const names = [state, credentials].map((path) => basename(path));
    let soon: ReturnType<typeof setTimeout> | undefined;
    watch(home, (_event, name) => {
      if (name === null || !names.includes(name)) return;
      clearTimeout(soon);
      soon = setTimeout(changed, 300);
    });
    return true;
  }
}
