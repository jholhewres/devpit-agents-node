import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { exec as defaultExec, type Exec, type ExecResult } from "../exec.ts";
import { writePrivateFile } from "../files.ts";

const NAME = /^dp-[A-Za-z0-9_-]{1,128}$/;
const CONF = ["set -g remain-on-exit on", "set -g history-limit 20000", ""].join("\n");

/** tmux expands formats in -c and pipe-pane: `#(cmd)` in a folder name would run. `##` keeps a literal `#`. */
function literal(value: string): string {
  return value.replaceAll("#", "##");
}

/** The tmux socket name of a node home, so each node has its own tmux server. */
export function tmuxSocketFor(home: string): string {
  return `devpit-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;
}

/** tmux on the node's own server (`-L`), always called with an argument list, never a shell. */
export class Tmux {
  /** tmux starts its server on the first command: new sessions go one at a time. */
  private creating: Promise<void> = Promise.resolve();

  constructor(
    readonly socket: string,
    private readonly confPath: string,
    private readonly bin = "tmux",
    private readonly run: Exec = defaultExec,
  ) {}

  private async tmux(args: string[], timeoutMs = 10_000, input?: string): Promise<ExecResult> {
    return this.run([this.bin, "-L", this.socket, "-f", this.confPath, ...args], {
      timeoutMs,
      ...(input !== undefined ? { input } : {}),
    });
  }

  /** An exact-match target: the session itself, or its current pane. */
  private target(name: string, pane = true): string {
    if (!NAME.test(name)) throw new Error("invalid tmux session name");
    return pane ? `=${name}:` : `=${name}`;
  }

  async newSession(input: {
    name: string;
    cwd: string;
    env: Record<string, string>;
    command: string[];
    cols?: number;
    rows?: number;
  }): Promise<void> {
    if (!NAME.test(input.name)) throw new Error("invalid tmux session name");
    const run = this.creating.then(() => this.create(input));
    this.creating = run.catch(() => {});
    return run;
  }

  private async create(input: {
    name: string;
    cwd: string;
    env: Record<string, string>;
    command: string[];
    cols?: number;
    rows?: number;
  }): Promise<void> {
    await writePrivateFile(this.confPath, CONF);
    const env = Object.entries(input.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const result = await this.tmux([
      "new-session",
      "-d",
      "-s",
      input.name,
      "-c",
      literal(input.cwd),
      "-x",
      String(input.cols ?? 200),
      "-y",
      String(input.rows ?? 50),
      ...env,
      "--",
      ...input.command,
    ]);
    if (result.code !== 0)
      throw new Error(`tmux new-session failed: ${result.stderr.trim().slice(0, 200)}`);
  }

  async has(name: string): Promise<boolean> {
    return (await this.tmux(["has-session", "-t", this.target(name, false)])).code === 0;
  }

  async list(): Promise<string[]> {
    const result = await this.tmux(["list-sessions", "-F", "#{session_name}"]);
    if (result.code !== 0) return [];
    return result.stdout.split("\n").filter((n) => NAME.test(n));
  }

  async kill(name: string): Promise<void> {
    await this.tmux(["kill-session", "-t", this.target(name, false)]);
  }

  /** The pane's visible screen only, without history. */
  async screen(name: string): Promise<string[]> {
    const result = await this.tmux(["capture-pane", "-p", "-J", "-t", this.target(name)]);
    return result.code === 0 ? result.stdout.split("\n") : [];
  }

  /** The last `lines` lines of the pane, wrapped lines joined, trailing blank lines dropped. */
  async capture(name: string, lines: number, escapes = false): Promise<string[]> {
    const result = await this.tmux([
      "capture-pane",
      "-p",
      "-J",
      ...(escapes ? ["-e"] : []),
      "-S",
      `-${Math.max(1, lines)}`,
      "-t",
      this.target(name),
    ]);
    if (result.code !== 0) return [];
    const out = result.stdout.replace(/\n$/, "").split("\n");
    while (out.length && out[out.length - 1]?.trim() === "") out.pop();
    return out.slice(-lines);
  }

  /** Whether the pane's process ended, and its exit status. */
  async pane(name: string): Promise<{ dead: boolean; status?: number } | undefined> {
    const result = await this.tmux([
      "list-panes",
      "-t",
      this.target(name),
      "-F",
      "#{pane_dead} #{pane_dead_status}",
    ]);
    if (result.code !== 0) return undefined;
    const [dead, status] = (result.stdout.split("\n")[0] ?? "").split(" ");
    const code = Number(status);
    return {
      dead: dead === "1",
      ...(dead === "1" && status !== "" && Number.isFinite(code) ? { status: code } : {}),
    };
  }

  /** Pastes text into the pane through a buffer (bracketed when the app asks for it). */
  async paste(name: string, text: string): Promise<void> {
    const buffer = `${name}-in`;
    const loaded = await this.tmux(["load-buffer", "-b", buffer, "-"], 10_000, text);
    if (loaded.code !== 0) throw new Error("tmux load-buffer failed");
    // -r keeps each LF: tmux would turn it into CR, an Enter that submits the line on its
    // own whenever the CLI has not turned on bracketed paste yet. LF is a newline in the input.
    const result = await this.tmux([
      "paste-buffer",
      "-d",
      "-p",
      "-r",
      "-b",
      buffer,
      "-t",
      this.target(name),
    ]);
    if (result.code !== 0) throw new Error("tmux paste-buffer failed");
  }

  async keys(name: string, ...keys: string[]): Promise<void> {
    await this.tmux(["send-keys", "-t", this.target(name), ...keys]);
  }

  /** Sends raw bytes to the pane as typed. */
  async bytes(name: string, data: Uint8Array): Promise<void> {
    if (!data.length) return;
    const hex = [...data].map((b) => b.toString(16).padStart(2, "0"));
    await this.tmux(["send-keys", "-t", this.target(name), "-H", ...hex]);
  }

  /**
   * Appends the pane's output to `file`. pipe-pane runs its command through
   * `sh`, so the command is built here from a checked absolute path, never
   * from text a caller passes.
   */
  async pipeToFile(name: string, file: string): Promise<void> {
    if (!isAbsolute(file) || /[\0\n\r]/.test(file)) throw new Error("invalid pipe file");
    const quoted = `'${file.replace(/'/g, `'\\''`)}'`;
    const result = await this.tmux([
      "pipe-pane",
      "-t",
      this.target(name),
      "-O",
      literal(`exec cat >> ${quoted}`),
    ]);
    if (result.code !== 0) throw new Error("tmux pipe-pane failed");
  }

  /** Stops piping the pane's output. */
  async unpipe(name: string): Promise<void> {
    await this.tmux(["pipe-pane", "-t", this.target(name)]);
  }

  async resize(name: string, cols: number, rows: number): Promise<void> {
    await this.tmux([
      "resize-window",
      "-t",
      this.target(name),
      "-x",
      String(cols),
      "-y",
      String(rows),
    ]);
  }
}
