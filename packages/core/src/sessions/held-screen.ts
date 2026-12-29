import { randomUUID } from "node:crypto";
import { z } from "zod";
import { menuOn } from "./ask.ts";
import { stripControl } from "./text.ts";

export const TRUST_PROMPT =
  /trust the files in this folder|one you trust|Do you trust|^\s*Trust this (?:folder|repository)\?\s*$/im;

/** A screen of the CLI's own that waits for a person: how it is known again, and since when it shows. */
export const heldScreen = z.object({
  id: z.string(),
  kind: z.string(),
  since: z.number(),
  print: z.string(),
});
export type HeldScreen = z.infer<typeof heldScreen>;

const KINDS: [kind: string, shows: RegExp][] = [
  ["trust_folder", TRUST_PROMPT],
  ["theme", /choose the text style/i],
  ["security_notes", /security notes:[\s\S]*press enter to continue/i],
];

const SAYS: Record<string, string> = {
  trust_folder:
    "Claude Code asks whether you trust this folder, as it loads the project's settings, hooks and MCP servers. Answer in the session's terminal, or trust the folder in the node's app on that computer.",
  theme:
    "Claude Code asks for its colors before it starts, so what was asked was not typed yet. Choose in the session's terminal.",
  security_notes:
    "Claude Code shows its security notes before it starts, so what was asked was not typed yet. Read them and press Enter in the session's terminal.",
  login: "Claude Code asks for a login. Log in to this account in the node's app on that computer.",
  menu: "Claude Code shows a menu in the session's terminal.",
  unknown:
    "Claude Code shows a screen of its own before it starts, so what was asked was not typed yet. Read it and answer in the session's terminal.",
};

/** What it says with no space and no border: a narrow terminal breaks a line anywhere. */
const joined = (lines: string[]) => stripControl(lines.join("")).replace(/[\s\u2500-\u259f]+/g, "");

/** Whether a login shows, whatever else does. */
export const showsLogin = (lines: string[]): boolean =>
  /selectloginmethod|pastecodehere|\/oauth\/authorize|loginsuccessful|loggedinas|enterthiscode|signinattheurl|hereifprompted|sk-ant-oat/i.test(
    joined(lines),
  );

const kindOf = (lines: string[]): string => {
  if (showsLogin(lines)) return "login";
  const screen = lines.join("\n");
  return KINDS.find(([, shows]) => shows.test(screen))?.[0] ?? (menuOn(lines) ? "menu" : "unknown");
};

const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}[\p{L}\p{N}-]*/gu;
/** The CLI's own logo, over the account it is on. */
const LOGO = /[\u2580-\u259f]{2}/;
/** What stands beside the account, with no space. */
const ACCOUNT =
  /organi[sz]ation|loginmethod|claudeproaccount|welcomeback|claudecodev\d|\u00b7claudepro|claudepro(?![a-z])|claude(?:max|team|enterprise|api)|usagebilling/i;
const KEY = /sk-ant-[\w.\u2026-]*/g;
const EDGE = /[\s\u2500-\u257f]/;

/** A line with no space nor border at its ends. By hand: an expression takes too long on a long run. */
function bared(line: string): string {
  let from = 0;
  let to = line.length;
  while (from < to && EDGE.test(line.charAt(from))) from++;
  while (to > from && EDGE.test(line.charAt(to - 1))) to--;
  return line.slice(from, to);
}

/** Runs of lines with no empty one between, or a box: a name may be broken over several. */
function blocks(lines: string[]): string[][] {
  const all: string[][] = [[]];
  for (const line of lines) {
    all.at(-1)?.push(line);
    if (line.trim() === "" || line.includes("\u2570")) all.push([]);
  }
  return all;
}

/**
 * What a screen says, without the account: that stays on this computer. A block that names it is
 * left out whole, and all of it when a login shows.
 */
export function withoutAccount(lines: string[]): string[] {
  if (showsLogin(lines)) return [];
  return blocks(lines.map((l) => stripControl(l).trimEnd())).flatMap((block, nth) => {
    // A box whose top is out of sight: what it said there is not known.
    if (nth === 0 && /^\s*[\u2502\u2570]/.test(block[0] ?? "")) return [];
    if (LOGO.test(block.join("\n")) || ACCOUNT.test(joined(block))) return [];
    const bare = block.map((l) => bared(l)).filter(Boolean);
    // At a line's edge, or only there once the lines are joined, it may go on in the next.
    const broken = bare.some((line, at) =>
      [...line.matchAll(EMAIL)].some(
        ({ index, 0: found }) =>
          (at > 0 && index === 0) || (at < bare.length - 1 && index + found.length === line.length),
      ),
    );
    const said = block.map((l) => l.replace(EMAIL, "[e-mail]").replace(KEY, "[key]"));
    const whole = bare.map((l) => l.replace(EMAIL, " ")).join("");
    return broken || /[^\s@]@(?:\p{L}|[\p{L}\p{N}-]+\.\p{L})/u.test(`${whole}\n${said.join("\n")}`)
      ? []
      : said;
  });
}

const textOf = (lines: string[]): string[] =>
  withoutAccount(lines).filter((l) => /[\p{L}\p{N}]/u.test(l));

/** The screen that shows, the same as `before` while only its numbers change, as a countdown's do. */
export function holdScreen(lines: string[], before: HeldScreen | undefined): HeldScreen {
  const kind = kindOf(lines);
  const text = lines.map((l) => l.trim()).filter(Boolean);
  const print = new Bun.CryptoHasher("sha256")
    .update(`${kind}\n${text.join("\n").replace(/\d+/g, "0")}`)
    .digest("hex")
    .slice(0, 32);
  return before?.print === print ? before : { id: randomUUID(), kind, since: Date.now(), print };
}

/** Whether it is one the node knows by its words, whatever else the CLI may still be drawing. */
export const knownScreen = (lines: string[]): boolean =>
  !["unknown", "trust_folder"].includes(kindOf(lines));

/** A CLI that says nothing, and since when. It may only be slow. What it shows is not told. */
export function noSignal(
  since: number,
  unanswered: boolean,
): { screen: HeldScreen; question: string } {
  const question = unanswered
    ? "Claude Code did not say that it took the last message, and its screen does not change. The message may not have arrived: look at the session's terminal before sending it again."
    : "Claude Code has said nothing for some minutes, and its screen does not change. It may still be working: look at the session's terminal.";
  return { screen: { id: randomUUID(), kind: "no_signal", since, print: "" }, question };
}

/** Whether it is the choice of colors, on the one that follows the terminal: an Enter grants nothing. */
export const usualTheme = (lines: string[]): boolean =>
  kindOf(lines) === "theme" &&
  lines.filter((l) => /^\s*\u276f/.test(l)).length === 1 &&
  lines.some((l) => /^\s*\u276f\s*(?:\u2714\s*)?Auto \(match terminal\)\s*$/.test(l));

/** What the person is told of it, whole: who tells it cuts it. The text of a login may carry a code, so it is left out. */
export function sayScreen(kind: string, lines: string[]): string {
  const says = SAYS[kind] ?? SAYS.unknown ?? "";
  if (kind === "login") return says;
  return `${says}\n\n${textOf(lines).join("\n")}`;
}
