/**
 * What the web sent to a session's live terminal, by its kind alone: enough to
 * log it and to tell who stopped a turn, without keeping what was typed.
 * - `stop`: Esc or Ctrl-C by itself, which stop a turn or close a prompt.
 * - `tap`: a button of the mouse, or a finger.
 * - `view`: the wheel, a drag, the focus, and what a terminal answers by itself.
 * - `keys`: anything else.
 */
export type Typed = "stop" | "tap" | "view" | "keys";

const ESC = "\u001b";
const CTRL_C = "\u0003";
/** One report of the mouse, as terminals write it since xterm's mode 1006: its button, and where. */
const MOUSE = new RegExp(`${ESC}\\[<(\\d{1,4});\\d{1,5};\\d{1,5}[Mm]`, "g");
/** The focus gained or lost, and a terminal's own answers to a program (kind, cursor, modes, colours). */
const ANSWERS = new RegExp(
  [
    `${ESC}\\[[IO]`,
    `${ESC}\\[[?>=]?[\\d;]*c`,
    `${ESC}\\[\\??\\d+;\\d+(?:;\\d+)?R`,
    `${ESC}\\[\\?[\\d;]+\\$y`,
    `${ESC}\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)`,
    `${ESC}P[^${ESC}]*${ESC}\\\\`,
  ].join("|"),
  "g",
);
/** Added to a button's number while the mouse moves, and for the wheel. */
const MOVES = 32 | 64;

export function typedKind(bytes: Uint8Array): Typed {
  const text = Buffer.from(bytes).toString("latin1");
  if (text === ESC || text === CTRL_C) return "stop";
  let tapped = false;
  const rest = text
    .replace(MOUSE, (_, button: string) => {
      if (!(Number(button) & MOVES)) tapped = true;
      return "";
    })
    .replace(ANSWERS, "");
  if (rest) return "keys";
  return tapped ? "tap" : "view";
}
