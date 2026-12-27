import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { exec as defaultExec, type Exec, type ExecResult, shellQuote } from "../exec.ts";
import { writePrivateFile } from "../files.ts";
import { type Asker, Lane } from "../lane.ts";
import { SESSION_DIR } from "./close.ts";
import {
  type Launch,
  type Modes,
  type Pane,
  PaneSilent,
  type Panes,
  restoring,
  type Size,
  type Snapshot,
} from "./panes.ts";

const NAME = /^dp-[A-Za-z0-9_-]{1,128}$/;
/** In every terminfo, unlike `tmux-256color`, which a Mac's own lacks. */
const TERM = "screen-256color";
const CONF = [
  "set -g remain-on-exit on",
  "set -g history-limit 20000",
  `set -g default-terminal ${TERM}`,
  "",
].join("\n");

/** tmux expands formats in -c and pipe-pane: `#(cmd)` in a folder name would run. `##` keeps a literal `#`. */
function literal(value: string): string {
  return value.replaceAll("#", "##");
}

/** The tmux socket name of a node home, so each node has its own tmux server. */
export function tmuxSocketFor(home: string): string {
  return `devpit-${createHash("sha256").update(home).digest("hex").slice(0, 8)}`;
}

const PANE = "#{pane_dead} #{pane_pid} #{window_activity} #{pane_dead_status}";

const SHOWN = [
  "cursor_x",
  "cursor_y",
  "pane_height",
  "cursor_flag",
  "alternate_on",
  "keypad_cursor_flag",
  "keypad_flag",
  "mouse_standard_flag",
  "mouse_button_flag",
  "mouse_all_flag",
  "mouse_sgr_flag",
  // Empty from a tmux that does not know it.
  "bracket_paste_flag",
]
  .map((name) => `#{${name}}`)
  .join(" ");

function parseModes(flags: string[]): Modes {
  const [alternate, cursorKeys, keypad, click, drag, any, sgr, paste] = flags.map((f) => f === "1");
  return {
    alternate: alternate === true,
    cursorKeys: cursorKeys === true,
    keypad: keypad === true,
    mouse: any ? "any" : drag ? "drag" : click ? "click" : "none",
    mouseSgr: sgr === true,
    paste: flags[7] ? paste : undefined,
  };
}

function parsePane(text: string): Pane {
  const [dead, pid, wrote, status] = text.split(" ");
  const number = (value: string | undefined) => (value ? Number(value) : Number.NaN);
  return {
    dead: dead === "1",
    ...(number(pid) > 1 ? { pid: number(pid) } : {}),
    ...(number(wrote) > 0 ? { wroteAt: number(wrote) * 1000 } : {}),
    ...(dead === "1" && Number.isFinite(number(status)) ? { status: number(status) } : {}),
  };
}

/** What tmux answers when there is no such session, or no server and so none at all. */
const NONE = /can't find|no server running|error connecting to/i;

/** Whether tmux answered at all. Its silence says nothing about a session. */
const answered = (result: ExecResult) =>
  !result.timedOut && (result.code === 0 || NONE.test(result.stderr));

/** tmux did not answer. Asked to type, it still may once it wakes up, unless `untouched`. */
const silence = (untouched: boolean) => new PaneSilent(untouched, "tmux");

/** Bytes typed by one command: each is a word of it, and tmux 3.8 refuses one of 1000 words. */
const KEYS_BYTES = 512;

/**
 * tmux on the node's own server (`-L`), always called with an argument list,
 * never a shell, and asked one thing at a time.
 */
export class Tmux implements Panes {
  /** Called when it stops answering and when it answers again. */
  onSilence: (silent: boolean) => void = () => {};
  private readonly lane = new Lane((silent) => this.onSilence(silent));

  constructor(
    readonly socket: string,
    private readonly confPath: string,
    private readonly bin = "tmux",
    private readonly run: Exec = defaultExec,
  ) {}

  /** It does not answer now: what is asked meanwhile fails at once. */
  get silent(): boolean {
    return this.lane.silent;
  }

  private tmux(asker: Asker, args: string[], input?: string): Promise<ExecResult> {
    return this.lane.ask(asker, async () => {
      try {
        return await this.run([this.bin, "-L", this.socket, "-f", this.confPath, ...args], {
          timeoutMs: 10_000,
          ...(input !== undefined ? { input } : {}),
        });
      } catch (error) {
        // It could not even be started, as when the account has no process left to
        // give: that too is silence, and no reason to stop halfway through a close.
        return { code: -1, stdout: "", stderr: (error as Error).message, timedOut: true };
      }
    });
  }

  /**
   * An exact-match target: the session itself, or the pane the node made in it,
   * the first of its first window, whichever one is shown now.
   */
  private target(name: string, pane = true): string {
    if (!NAME.test(name)) throw new Error("invalid tmux session name");
    return pane ? `=${name}:0.0` : `=${name}`;
  }

  async launch({ name, cwd, env, command, dir, exitFile }: Launch): Promise<void> {
    // Values never go on a command line, which other local accounts can read:
    // a private file holds them, and the wrapper loads and removes it.
    const envFile = join(dir, "env.sh");
    await writePrivateFile(
      envFile,
      Object.entries(env)
        .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
        .map(([k, v]) => `export ${k}=${shellQuote(v)}\n`)
        .join(""),
    );
    // tmux can lose a pane's exit status; a fixed wrapper records it. Arguments stay argv, never shell text.
    // `env -i` drops what the long-lived tmux server inherited: the CLI gets env.sh and the terminal type only.
    // The type is said here: a server that runs since before keeps the settings it started with.
    // One that was opened before under this id left its own.
    await rm(exitFile, { force: true });
    const inner =
      '. "$1" || exit 97; rm -f "$1"; shift; "$@"; code=$?; printf %s "$code" > "$0"; exit "$code"';
    const wrapper = [
      "sh",
      "-c",
      `exec env -i TERM=${TERM} COLORTERM=truecolor "$@"`,
      "sh",
      // From its start, so this shell is known as the session's too.
      `${SESSION_DIR}=${dir}`,
      "/bin/sh",
      "-c",
      inner,
      exitFile,
      envFile,
    ];
    await this.newSession({ name, cwd, env: {}, command: [...wrapper, ...command] });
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
    await writePrivateFile(this.confPath, CONF);
    const env = Object.entries(input.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const result = await this.tmux("type", [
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
    return (await this.tmux("node", ["has-session", "-t", this.target(name, false)])).code === 0;
  }

  async list(): Promise<string[]> {
    const result = await this.tmux("node", ["list-sessions", "-F", "#{session_name}"]);
    if (result.code !== 0) return [];
    return result.stdout.split("\n").filter((n) => NAME.test(n));
  }

  /** Ends a session; false when tmux did not answer, so it may still be there. */
  async kill(name: string): Promise<boolean> {
    return answered(await this.tmux("end", ["kill-session", "-t", this.target(name, false)]));
  }

  /** The pane's visible screen only, without history. */
  async screen(name: string): Promise<string[]> {
    const result = await this.tmux("node", ["capture-pane", "-p", "-J", "-t", this.target(name)]);
    return result.code === 0 ? result.stdout.split("\n") : [];
  }

  /** The last `lines` lines of the pane, wrapped lines joined, trailing blank lines dropped. */
  async capture(name: string, lines: number, escapes = false): Promise<string[]> {
    const result = await this.tmux("cloud", [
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

  /**
   * Every pane of one session, the node's own first, then those opened in it
   * since; none when there is no such session, undefined when tmux did not answer.
   */
  async panesOf(name: string): Promise<Pane[] | undefined> {
    const result = await this.tmux("node", [
      "list-panes",
      "-s",
      "-t",
      this.target(name, false),
      "-F",
      PANE,
    ]);
    if (!answered(result)) return undefined;
    return result.code === 0 ? result.stdout.split("\n").filter(Boolean).map(parsePane) : [];
  }

  /**
   * Every session's pane, in one question whatever their number. Undefined when
   * tmux did not answer, which says nothing about the sessions.
   */
  async panes(): Promise<Map<string, Pane> | undefined> {
    const result = await this.tmux("node", ["list-panes", "-a", "-F", `#{session_name} ${PANE}`]);
    if (!answered(result)) return undefined;
    const panes = new Map<string, Pane>();
    for (const line of result.stdout.split("\n")) {
      const name = line.slice(0, line.indexOf(" "));
      // The session's first pane is the one the node made.
      if (NAME.test(name) && !panes.has(name))
        panes.set(name, parsePane(line.slice(name.length + 1)));
    }
    return panes;
  }

  /** When someone attached to the session last pressed a key, in ms; 0 when nobody is attached. */
  async lastInput(name: string): Promise<number> {
    const result = await this.tmux("node", [
      "list-clients",
      "-t",
      this.target(name, false),
      "-F",
      "#{client_activity}",
    ]);
    if (result.code !== 0) return 0;
    return Math.max(0, ...result.stdout.split("\n").map((line) => Number(line) * 1000 || 0));
  }

  /**
   * Pastes text into the pane through a buffer (bracketed when the app asks for it).
   * `ready` is asked once tmux holds the text: with false nothing is pasted, and it answers false.
   */
  async paste(name: string, text: string, ready?: () => Promise<boolean>): Promise<boolean> {
    const buffer = `${name}-in`;
    const loaded = await this.tmux("type", ["load-buffer", "-b", buffer, "-"], text);
    // The text goes with its sender: a tmux that wakes up later has nothing to paste.
    if (loaded.timedOut) throw silence(true);
    if (loaded.code !== 0) throw new Error("tmux load-buffer failed");
    if (ready && !(await ready())) return false;
    // -r keeps each LF: tmux would turn it into CR, an Enter that submits the line on its
    // own whenever the CLI has not turned on bracketed paste yet. LF is a newline in the input.
    const result = await this.tmux("type", [
      "paste-buffer",
      "-d",
      "-p",
      "-r",
      "-b",
      buffer,
      "-t",
      this.target(name),
    ]);
    if (result.timedOut) throw silence(false);
    if (result.code !== 0) throw new Error("tmux paste-buffer failed");
    return true;
  }

  /** Whether tmux still holds a text for the pane: pasting it takes it away, in one go. */
  async unpasted(name: string): Promise<boolean> {
    const held = await this.tmux("type", ["show-buffer", "-b", `${name}-in`]);
    return !held.timedOut && held.code === 0;
  }

  async keys(name: string, ...keys: string[]): Promise<void> {
    await this.press(name, ...keys);
  }

  private async press(name: string, ...keys: string[]): Promise<void> {
    const result = await this.tmux("type", ["send-keys", "-t", this.target(name), ...keys]);
    if (result.timedOut) throw silence(false);
    if (result.code !== 0) throw new Error("tmux send-keys failed");
  }

  /** Sends raw bytes to the pane as typed. */
  async bytes(name: string, data: Uint8Array): Promise<void> {
    if (!data.length) return;
    for (let at = 0; at < data.length; at += KEYS_BYTES) {
      const hex = [...data.subarray(at, at + KEYS_BYTES)].map((b) =>
        b.toString(16).padStart(2, "0"),
      );
      await this.press(name, "-H", ...hex);
    }
  }

  /**
   * Appends the pane's output to `file`. pipe-pane runs its command through
   * `sh`, so the command is built here from a checked absolute path, never
   * from text a caller passes. Answers the pane as it was when the file
   * began, with up to `history` lines of its scrollback: tmux does it all in
   * one go, so what the pane writes is in one of the two, never in both.
   */
  async pipeToFile(name: string, file: string, history = 0): Promise<Snapshot> {
    if (!isAbsolute(file) || /[\0\n\r]/.test(file)) throw new Error("invalid pipe file");
    const quoted = `'${file.replace(/'/g, `'\\''`)}'`;
    const result = await this.tmux("node", [
      "pipe-pane",
      "-t",
      this.target(name),
      "-O",
      literal(`exec cat >> ${quoted}`),
      ";",
      "capture-pane",
      "-p",
      "-J",
      "-e",
      "-S",
      history > 0 ? `-${history}` : "0",
      "-t",
      this.target(name),
      ";",
      "display-message",
      "-p",
      "-t",
      this.target(name),
      SHOWN,
    ]);
    if (result.code !== 0) throw new Error("tmux pipe-pane failed");
    const lines = result.stdout.replace(/\n$/, "").split("\n");
    const said = (lines.pop() ?? "").split(" ");
    const [column = 0, row = 0, height = 1, shown = 1] = said.map(Number);
    return {
      lines,
      cursor: { column, up: Math.max(0, height - 1 - row), hidden: shown === 0 },
      modes: restoring(parseModes(said.slice(4))),
    };
  }

  /** Stops piping the pane's output. */
  async unpipe(name: string): Promise<void> {
    await this.tmux("node", ["pipe-pane", "-t", this.target(name)]);
  }

  /** tmux takes lines back wherever the cursor is, the web only with it on the last row. */
  async growsAsWeb(name: string): Promise<boolean> {
    const { stdout } = await this.tmux("node", [
      "display-message",
      "-p",
      "-t",
      this.target(name),
      "#{cursor_y} #{pane_height}",
    ]);
    const [row = 0, height = 0] = stdout.trim().split(" ").map(Number);
    // No answer counts as no: the past is only drawn once more.
    return height > 0 && row >= height - 1;
  }

  async resize(name: string, cols: number, rows: number): Promise<Size | undefined> {
    const result = await this.tmux("node", [
      "resize-window",
      "-t",
      this.target(name),
      "-x",
      String(cols),
      "-y",
      String(rows),
      ";",
      "display-message",
      "-p",
      "-t",
      this.target(name),
      "#{pane_width} #{pane_height}",
    ]);
    const [width, height] = result.stdout.trim().split(" ").map(Number);
    return result.code === 0 && width && height ? { cols: width, rows: height } : undefined;
  }
}
