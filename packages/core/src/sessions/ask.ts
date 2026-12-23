import type { PermissionLevel, SessionAsk } from "@devpit/protocol";
import { parseForm } from "./form.ts";

type AskChoice = SessionAsk["options"][number];

/** One option of a permission dialog the operator may pick from the web. */
export type AskOption = {
  choice: AskChoice;
  /** Its number on screen. */
  index: number;
  text: string;
  /** The level a "switch to … mode" option puts the session at. */
  grants?: PermissionLevel;
};

/** A permission dialog as read from a session's screen. */
export type ParsedAsk = {
  /** Its question and option texts, to tell one dialog from the next. */
  fingerprint: string;
  question: string;
  options: AskOption[];
  /** The option number the CLI's selection is on. */
  selected: number | undefined;
  /** The lines between the rule above the dialog and its question, trimmed. */
  body: string[];
  /** The dialog is taller than the screen: `body` is what shows of it, without its top. */
  cut: boolean;
};

const QUESTION = /^\s*(Do you want to .{1,300}\?)\s*$/;
// Read without the spaces at its end, and with one run of them in each place: a line of nothing
// but spaces, as long as a screen, is read in one go.
const OPTION = /^\s*(?:(\u276f)\s*)?(\d)\.\s+(\S.*)$/;
/** The rule the CLI draws above a dialog. */
const BORDER = /^\s*\u2500{8,}\s*$/;
/** The rest of an option that takes more than one line, under its text. */
const OPTION_REST = /^\s{5,}(\S.*)$/;
/** What it says under the options of one whose top does not fit. */
const CUT = /^\s*\u2191 \d+ more lines?(?: \u00b7 .{0,80})?\s*$/;

/**
 * The dialog's body (the command or the edit it asks about), up to the rule above it; none
 * without one, unless the CLI says that the top is out of view: then all of the screen is it.
 */
function bodyOf(lines: string[], question: number, cut: boolean): string[] {
  const top = cut ? -1 : lines.slice(0, question).findLastIndex((l) => BORDER.test(l));
  return cut || top >= 0 ? lines.slice(top + 1, question).map((l) => l.trim()) : [];
}

/**
 * The mode a "Yes, and switch to … mode" option turns on, as a level. None for
 * one that also opens a folder for the session: it grants more than a level.
 */
function grantOf(text: string): PermissionLevel | undefined {
  const mode = /^Yes, and switch to (.+)$/i.exec(text)?.[1];
  if (!mode || /;\s*yes\b/i.test(mode)) return undefined;
  if (/^accept edits\b/i.test(mode)) return "default";
  if (/^auto mode\b/i.test(mode)) return "auto";
  return undefined;
}

/** The keys of a menu, under it, where Enter would choose what is highlighted. */
const MENU = /enter to (?:confirm|select)|space to toggle/i;
/** The plan's menu names no such key: an option selected over this. */
const LEAVE = /esc to cancel/i;
const SELECTED = /^\s*\u276f\s*\d\.\s/;
/** What stands at the end of the screen while an open dialog is scrolled away or behind the transcript. */
const OUT_OF_VIEW = /waiting for your answer \(ctrl\+end\)|^\s*dialog waiting \u00b7 /im;

/** The last lines there are: the CLI's own, under all that a session can show. */
const footer = (screen: string[]) =>
  screen
    .filter((line) => line.trim())
    .slice(-3)
    .join("\n");

/** Whether a dialog is open that the screen does not show now: its operator reads further up. */
export const outOfView = (screen: string[]): boolean => OUT_OF_VIEW.test(footer(screen));

/** Whether a screen shows a choice, of any kind: any Enter would make it. */
export function menuOn(screen: string[]): boolean {
  if (parseAsk(screen) !== undefined || parseForm(screen) || outOfView(screen)) return true;
  const keys = footer(screen);
  if (MENU.test(keys)) return true;
  const top = screen.findLastIndex((line) => BORDER.test(line));
  return LEAVE.test(keys) && screen.slice(top + 1).some((line) => SELECTED.test(line));
}

/**
 * The permission dialog Claude Code shows at the bottom of a screen, if any:
 * "Do you want to …?" with numbered options. Only Yes, No and a "switch to
 * accept edits / auto mode" option are offered; one that saves a standing rule
 * ("always allow … from this project") never is. Screen text is data: it only
 * picks among options the CLI itself draws.
 */
export function parseAsk(lines: string[]): ParsedAsk | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const question = QUESTION.exec(lines[i] ?? "")?.[1];
    if (!question) continue;
    const drawn: { index: number; text: string }[] = [];
    let selected: number | undefined;
    let rows = 0;
    for (const row of lines.slice(i + 1)) {
      const line = row.trimEnd();
      const option = OPTION.exec(line);
      const last = drawn.at(-1);
      const rest = last && !option ? OPTION_REST.exec(line)?.[1] : undefined;
      if (!option && !rest) break;
      rows++;
      if (last && rest) last.text = `${last.text} ${rest}`;
      if (!option) continue;
      const index = Number(option[2]);
      if (option[1]) selected = index;
      drawn.push({ index, text: option[3] ?? "" });
    }
    const options: AskOption[] = [];
    const yes = drawn.find((o) => /^yes$/i.test(o.text));
    if (yes) options.push({ choice: "yes", ...yes });
    const switching = drawn.find((o) => grantOf(o.text));
    if (switching)
      options.push({ choice: "yes_auto", ...switching, grants: grantOf(switching.text) });
    const no = drawn.find((o) => /^no\b/i.test(o.text));
    if (no) options.push({ choice: "no", ...no });
    // Not a permission dialog the node knows unless it offers both Yes and No.
    if (!yes || !no) return undefined;
    const cut = lines.slice(i + 1 + rows).some((l) => CUT.test(l));
    const body = bodyOf(lines, i, cut);
    return {
      // The body tells two prompts with the same question apart.
      fingerprint: [...body, question, ...drawn.map((o) => `${o.index}.${o.text}`)].join("\n"),
      question,
      options,
      selected,
      body,
      cut,
    };
  }
  return undefined;
}
