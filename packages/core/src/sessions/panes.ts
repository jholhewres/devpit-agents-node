/** What a session's pane runs, as what keeps it says. */
export type Pane = {
  /** Its process ended; the pane is kept for its last screen. */
  dead: boolean;
  pid?: number;
  status?: number;
  /** When it last wrote anything, in ms, known to the second. */
  wroteAt?: number;
};

/** A pane as a terminal opened on it shows it. */
export type Snapshot = {
  /** Its scrollback, then every row of its screen, the blank ones too. */
  lines: string[];
  /** Where its cursor is: the column, and how many rows above the screen's last one. */
  cursor: { column: number; up: number; hidden: boolean };
  /** What sets an empty terminal's modes as its program set this one's (`restoring`). */
  modes?: string;
};

export type Size = { cols: number; rows: number };

/** What a pane's program asked of its terminal. */
export type Modes = {
  alternate: boolean;
  cursorKeys: boolean;
  keypad: boolean;
  /** Undefined where the terminal does not tell. */
  paste: boolean | undefined;
  mouse: "none" | "click" | "drag" | "any";
  mouseSgr: boolean;
};

const MOUSE = { none: 0, click: 1000, drag: 1002, any: 1003 };

/**
 * The escapes that give another terminal these modes. A paste is marked when nobody
 * knows: every CLI the node opens asks for it, and unmarked each line would be sent.
 */
export function restoring({ alternate, cursorKeys, keypad, paste, mouse, mouseSgr }: Modes) {
  const modes = [
    alternate && 1049,
    cursorKeys && 1,
    keypad && 66,
    paste !== false && 2004,
    MOUSE[mouse],
    mouseSgr && 1006,
  ];
  return modes.map((mode) => (mode ? `\x1b[?${mode}h` : "")).join("");
}

/** A session's program and what it starts with. */
export type Launch = {
  name: string;
  cwd: string;
  /** All of its environment, values that nobody else may read among them. */
  env: Record<string, string>;
  command: string[];
  /** The session's private folder. */
  dir: string;
  /** Gets the program's exit code once it ends. */
  exitFile: string;
};

/** No answer. Asked to type, the pane still may get it later, unless `untouched`. */
export class PaneSilent extends Error {
  constructor(
    readonly untouched: boolean,
    what = "the session's terminal",
  ) {
    super(`${what} did not answer`);
  }
}

/**
 * The terminals the sessions run in, which outlive the node: tmux on Linux and
 * macOS (`Tmux`), a process for each on Windows (`HostedPanes`).
 */
export interface Panes {
  /** Called when it stops answering and when it answers again. */
  onSilence: (silent: boolean) => void;
  /** It does not answer now: what is asked meanwhile fails at once. */
  readonly silent: boolean;
  launch(input: Launch): Promise<void>;
  list(): Promise<string[]>;
  /** Ends a session; false without an answer, so it may still be there. */
  kill(name: string): Promise<boolean>;
  /** The visible screen only, without history; empty without an answer. */
  screen(name: string): Promise<string[]>;
  /** The last `lines` lines, wrapped ones joined, trailing blank ones dropped. */
  capture(name: string, lines: number, escapes?: boolean): Promise<string[]>;
  /** One session's panes, the node's own first; none without the session, undefined without an answer. */
  panesOf(name: string): Promise<Pane[] | undefined>;
  /** Every session's own pane. Undefined without an answer, which says nothing about the sessions. */
  panes(): Promise<Map<string, Pane> | undefined>;
  /** When someone at this computer last pressed a key in it, in ms; 0 when nobody is there. */
  lastInput(name: string): Promise<number>;
  /** Pastes text, bracketed when the program asks for it, unless `ready` then says no. */
  paste(name: string, text: string, ready?: () => Promise<boolean>): Promise<boolean>;
  /** Whether a text handed over is known not to have reached the program. */
  unpasted(name: string): Promise<boolean>;
  /** Presses keys by tmux's names for them. */
  keys(name: string, ...keys: string[]): Promise<void>;
  /** Types raw bytes. */
  bytes(name: string, data: Uint8Array): Promise<void>;
  /** Appends what it writes from now on to `file`, and answers it as it was until then. */
  pipeToFile(name: string, file: string, history?: number): Promise<Snapshot>;
  unpipe(name: string): Promise<void>;
  /** Whether growing taller takes no line back from the past that the web keeps in it. */
  growsAsWeb(name: string): Promise<boolean>;
  /** Gives it a size, and answers the size it then has; undefined without an answer. */
  resize(name: string, cols: number, rows: number): Promise<Size | undefined>;
}
