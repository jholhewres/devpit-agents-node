import { timingSafeEqual } from "node:crypto";
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import xterm, { type IBufferCell, type IBufferLine } from "@xterm/headless";
import { Job } from "../windows/kernel.ts";
import { runnable } from "../windows/programs.ts";
import { type Pane, restoring, type Snapshot } from "./panes.ts";

/** What the node writes on a host's stdin: the session's program, and how the node reaches it. */
export type Hosted = {
  /** The socket it listens on, in a folder only this account may open. */
  socket: string;
  /** What each question must carry. */
  secret: string;
  cwd: string;
  env: Record<string, string>;
  command: string[];
  exitFile: string;
  cols: number;
  rows: number;
};

const SCROLLBACK = 20_000;
const MAX_ASKED = 16 * 1024 * 1024;
/** What a program wrote last may come after its end. */
const LAST_WORDS_MS = 200;

/** xterm's names for what a program is told of the mouse. */
const MOUSE = { none: "none", x10: "click", vt200: "click", drag: "drag", any: "any" } as const;
const ESC = "\u001b";
/** The keys the node presses, by tmux's names. */
const KEYS: Record<string, string> = {
  Enter: "\r",
  Escape: ESC,
  "C-c": "\u0003",
  "C-End": `${ESC}[1;5F`,
  PageUp: `${ESC}[5~`,
};
const ARROWS: Record<string, string> = { Up: "A", Down: "B", Right: "C", Left: "D" };

/** How a cell looks, as the escape that draws it. */
function styleOf(cell: IBufferCell): string {
  const codes: (number | string)[] = [];
  if (cell.isBold()) codes.push(1);
  if (cell.isDim()) codes.push(2);
  if (cell.isItalic()) codes.push(3);
  if (cell.isUnderline()) codes.push(4);
  if (cell.isInverse()) codes.push(7);
  if (cell.isStrikethrough()) codes.push(9);
  const colour = (base: 38 | 48, rgb: boolean, palette: boolean, value: number) => {
    if (rgb) codes.push(`${base};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}`);
    else if (palette) codes.push(`${base};5;${value}`);
  };
  colour(38, cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor());
  colour(48, cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor());
  return codes.length ? `${ESC}[${codes.join(";")}m` : "";
}

/** A row with its colours; blank cells at its end are left out. */
function styled(row: IBufferLine): string {
  let out = "";
  let last = "";
  let blank = "";
  for (let x = 0; x < row.length; x++) {
    const cell = row.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const style = styleOf(cell);
    const text = cell.getChars() || " ";
    const change = style === last ? "" : `${ESC}[m${style}`;
    last = style;
    blank += `${change}${text}`;
    if (text !== " " || style) {
      out += blank;
      blank = "";
    }
  }
  return last ? `${out}${ESC}[m` : out;
}

/**
 * Holds one session where there is no tmux: its program in a pseudo-terminal,
 * what its screen shows, and a socket the node asks through. It outlives the
 * node, and ends with all the program started (on Windows, whatever it did to
 * get away).
 */
export async function hostSession(hosted: Hosted): Promise<void> {
  // First: from here on, all that starts is in it, and none can leave.
  if (process.platform === "win32" && !Job.make().add())
    throw new Error("the session's processes cannot be held together");
  const screen = new xterm.Terminal({
    cols: hosted.cols,
    rows: hosted.rows,
    scrollback: SCROLLBACK,
    allowProposedApi: true,
  });
  let pipe: number | undefined;
  let wroteAt = Date.now();
  let status: number | undefined;
  const wrote = (data: Uint8Array) => {
    wroteAt = Date.now();
    screen.write(data);
    try {
      if (pipe !== undefined) writeSync(pipe, data);
    } catch {
      // A full disk: the stream misses it, the screen does not.
    }
  };
  const unpipe = () => {
    if (pipe !== undefined) closeSync(pipe);
    pipe = undefined;
  };

  let program: ReturnType<typeof start> | undefined;
  const start = () =>
    Bun.spawn(runnable(hosted.command, hosted.env), {
      cwd: hosted.cwd,
      env: { TERM: "xterm-256color", ...hosted.env },
      terminal: {
        cols: hosted.cols,
        rows: hosted.rows,
        // The buffer may be used again once this returns.
        data: (_, data) => wrote(data.slice()),
      },
    });
  const ended = (code: number) => {
    status = code;
    // Read as a short number: Windows' own codes for a crash are longer.
    writeFileSync(hosted.exitFile, String(code >= 0 && code < 1e6 ? code : 1), { mode: 0o600 });
  };
  const type = (text: string | Uint8Array) => {
    if (status === undefined) program?.terminal?.write(text);
  };
  // What the program asks of its terminal (where its cursor is, which one it is).
  screen.onData(type);

  /** Once all that was written is on the screen, and before anything written since. */
  const drawn = <T>(read: () => T) =>
    new Promise<T>((resolve) => screen.write("", () => resolve(read())));
  /**
   * Rows from `first` on, each as it stands. Windows' pseudo-terminal gives a
   * row as wide as the screen and the one under it as one long line, so which
   * were wrapped is not known: joined, a dialog's question was lost in its rule.
   */
  const rows = (first: number, escapes: boolean): string[] => {
    const { active } = screen.buffer;
    const out: string[] = [];
    for (let y = Math.max(0, first); y < active.baseY + screen.rows; y++) {
      const row = active.getLine(y);
      out.push(!row ? "" : escapes ? styled(row) : row.translateToString(true));
    }
    return out;
  };

  type Asked = Record<string, unknown>;
  const answers: Record<string, (asked: Asked) => unknown> = {
    state: (): Pane => ({
      dead: status !== undefined,
      ...(program ? { pid: program.pid } : {}),
      ...(status !== undefined ? { status } : {}),
      wroteAt,
    }),
    screen: () => drawn(() => rows(screen.buffer.active.baseY, false)),
    capture: ({ lines, escapes }) =>
      drawn(() => {
        const out = rows(
          screen.buffer.active.baseY + screen.rows - Math.max(screen.rows, Number(lines)),
          escapes === true,
        );
        while (out.length && out.at(-1)?.trim() === "") out.pop();
        return out.slice(-Number(lines));
      }),
    paste: ({ text }) => {
      const clean = String(text);
      // The pseudo-terminal of an older Windows keeps to itself that the program asked for it.
      const marked =
        screen.modes.bracketedPasteMode || (process.platform === "win32" && clean.includes("\n"));
      type(marked ? `${ESC}[200~${clean}${ESC}[201~` : clean);
    },
    keys: ({ keys }) => {
      const [first, ...rest] = keys as string[];
      if (first === "-l") return type(rest.join(""));
      for (const key of keys as string[]) {
        const arrow = ARROWS[key];
        const lead = screen.modes.applicationCursorKeysMode ? "O" : "[";
        type(arrow ? `${ESC}${lead}${arrow}` : (KEYS[key] ?? key));
      }
    },
    bytes: ({ data }) => type(Buffer.from(String(data), "base64")),
    pipe: async ({ file, history }): Promise<Snapshot> => {
      const path = String(file);
      if (!isAbsolute(path)) throw new Error("invalid pipe file");
      unpipe();
      pipe = openSync(path, "a", 0o600);
      return drawn(() => {
        const { active } = screen.buffer;
        return {
          lines: rows(active.baseY - Number(history), true),
          cursor: {
            column: active.cursorX,
            up: Math.max(0, screen.rows - 1 - active.cursorY),
            hidden: hidden,
          },
          modes: restoring({
            alternate: active.type === "alternate",
            cursorKeys: screen.modes.applicationCursorKeysMode,
            keypad: screen.modes.applicationKeypadMode,
            // The pseudo-terminal of an older Windows keeps it to itself.
            paste: screen.modes.bracketedPasteMode || undefined,
            mouse: MOUSE[screen.modes.mouseTrackingMode],
            mouseSgr: screen.modes.mouseTrackingMode !== "none",
          }),
        };
      });
    },
    unpipe,
    resize: ({ cols, rows: height }) => {
      const [w, h] = [Number(cols), Number(height)];
      if (status === undefined) program?.terminal?.resize(w, h);
      screen.resize(w, h);
      return { cols: screen.cols, rows: screen.rows };
    },
    end: () => {
      // Answered first. On Windows what is left in the job goes with this process.
      setTimeout(() => {
        server.stop(true);
        if (status === undefined) program?.kill("SIGKILL");
        process.exit(0);
      }, 20);
    },
  };
  // xterm says whether the cursor shows to nobody: the program's own words are followed.
  let hidden = false;
  for (const [final, hides] of [
    ["h", false],
    ["l", true],
  ] as const)
    screen.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
      if (params.includes(25)) hidden = hides;
      return false;
    });

  const secret = Buffer.from(`Bearer ${hosted.secret}`);
  const server = Bun.serve({
    unix: hosted.socket,
    maxRequestBodySize: MAX_ASKED,
    fetch: async (req) => {
      const said = Buffer.from(req.headers.get("authorization") ?? "");
      if (said.length !== secret.length || !timingSafeEqual(said, secret))
        return new Response(null, { status: 401 });
      const answer = answers[new URL(req.url).pathname.slice(1)];
      if (!answer) return new Response(null, { status: 404 });
      try {
        return Response.json((await answer((await req.json()) as Asked)) ?? null);
      } catch (error) {
        return new Response((error as Error).message, { status: 500 });
      }
    },
  });

  try {
    program = start();
  } catch (error) {
    wrote(new TextEncoder().encode(`${(error as Error).message}\r\n`));
    ended(127);
    return;
  }
  const code = await program.exited;
  while (Date.now() - wroteAt < LAST_WORDS_MS) await Bun.sleep(LAST_WORDS_MS / 4);
  ended(code);
}

/** `devpit-node session-host`: what the node starts for each session (`HostedPanes`). */
export async function runSessionHost(input: ReadableStream<Uint8Array>): Promise<void> {
  await hostSession((await new Response(input).json()) as Hosted);
}
