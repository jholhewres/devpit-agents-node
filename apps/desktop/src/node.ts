import { closeSync, existsSync, mkdirSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type HeldByApp, heldByApp, holdByApp } from "../../../packages/core/src/app.ts";
import {
  defaultHome,
  type NodePaths,
  nodeEnv,
  nodePaths,
} from "../../../packages/core/src/paths.ts";
import { openLog } from "./held.ts";

type Env = Record<string, string | undefined>;

/** What `devpit-node status --json` says, as far as the app shows it. */
export type Status = {
  paired: boolean;
  /** Whether it is paired is not known: its file cannot be read. */
  unreadable?: boolean;
  running: boolean;
  connected: boolean;
  sessions?: number;
  /** It runs nothing, and nothing waits or is asked in a session. */
  idle?: boolean;
  /** Undefined with no service of this account. */
  autostart?: boolean;
  /** A server's service, root's to change. */
  system?: boolean;
  /** The app can run it: an older version only runs as a service. */
  app?: boolean;
};
const NOTHING: Status = { paired: false, running: false, connected: false };

export type Page = { url: string; close(): void };

const PAGE_MS = 20_000;

/**
 * The PATH of this account's terminals, where Claude Code and tmux are found: a
 * desktop starts its programs with a shorter one.
 */
export async function shellPath(env: Env, ms = 5000): Promise<string | undefined> {
  const shell = env.SHELL;
  if (!shell || !existsSync(shell)) return undefined;
  const ran = Bun.spawn([shell, "-lic", 'printf "\\n<%s>\\n" "$PATH"'], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let path: string | undefined;
  const read = async () => {
    const decoder = new TextDecoder();
    let said = "";
    // Not to its end: what a shell's own files leave running holds it open.
    for await (const chunk of ran.stdout) {
      said += decoder.decode(chunk, { stream: true });
      path = /^<(.+)>$/m.exec(said)?.[1];
      if (path) return;
    }
  };
  await Promise.race([read().catch(() => {}), Bun.sleep(ms)]);
  ran.kill("SIGKILL");
  return path
    ?.split(":")
    .filter((dir, i, all) => dir.startsWith("/") && all.indexOf(dir) === i)
    .join(":");
}

/** The node of this computer, asked only through its own command. */
export class LocalNode {
  private env: Env;
  private readonly paths: NodePaths;

  constructor(private readonly given: Env = process.env) {
    this.env = given;
    this.paths = nodePaths(defaultHome(given, nodeEnv(given.DEVPIT_AGENTS_ENV)));
  }

  /** How the app runs the node; undefined while a service does, or nothing yet. */
  async held(): Promise<HeldByApp | undefined> {
    const how = await heldByApp(this.paths);
    if (how) {
      // What this app happened to be started with says nothing of the node.
      const { CLAUDE_CONFIG_DIR: _, DEVPIT_NODE_CLOUD: cloud, ...rest } = this.given;
      this.env = { ...rest, ...(how.service ? {} : { DEVPIT_NODE_CLOUD: cloud }), ...how.env };
    } else this.env = this.given;
    return how;
  }

  /** Has the app run the node from here on, where no service did before. */
  async take(): Promise<void> {
    const PATH = await shellPath(this.given).catch(() => undefined);
    mkdirSync(this.paths.home, { recursive: true, mode: 0o700 });
    await holdByApp(this.paths, { env: PATH ? { PATH } : {} });
    await this.held();
  }

  /** The node itself, which the app holds by its stdin. */
  spawn() {
    const binary = this.binary();
    if (!binary) throw new Error("devpit-node is not installed");
    const log = openLog(this.log);
    try {
      return Bun.spawn([binary, "run", "--app"], {
        env: this.env,
        cwd: homedir(),
        stdin: "pipe",
        stdout: "ignore",
        stderr: log,
      });
    } finally {
      closeSync(log);
    }
  }

  get log(): string {
    return join(this.paths.home, "app.log");
  }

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

  /** Undefined when it does not say. */
  async status(): Promise<Status | undefined> {
    try {
      // It ends with 1 when the node is not paired, and tells all the same.
      return { ...NOTHING, ...(JSON.parse((await this.run("status", "--json")).out) as Status) };
    } catch {
      return undefined;
    }
  }

  /**
   * The node's own page, served for this window alone: it ends with it.
   * `approve` is told where a pairing's code is approved, once there is one.
   */
  async openPage(
    approve: (url: string) => void = () => {},
    start: () => void = () => {},
  ): Promise<Page> {
    const binary = this.binary();
    if (!binary) throw new Error("devpit-node is not installed");
    const ran = Bun.spawn([binary, "screen"], {
      env: { ...this.env, DEVPIT_IN_APP: "1" },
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
          if (line === "The page asks to start the node.") start();
        }
      }
    };
    const ended = () => page.reject(new Error("The node's page did not open"));
    void read().then(ended, ended);
    return page.promise.finally(() => clearTimeout(late));
  }

  /** Calls `changed` when the node's state or pairing is written; false while it has no home. */
  watch(changed: () => void): boolean {
    const { home, state, credentials } = this.paths;
    if (!existsSync(home)) return false;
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
