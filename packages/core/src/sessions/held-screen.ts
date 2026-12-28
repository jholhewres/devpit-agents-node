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
  ["login", /select login method|paste code here|\/oauth\/authorize/i],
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

const kindOf = (lines: string[]): string => {
  const screen = lines.join("\n");
  return KINDS.find(([, shows]) => shows.test(screen))?.[0] ?? (menuOn(lines) ? "menu" : "unknown");
};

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

/** A CLI that says nothing: since when, and what its screen shows. It may only be slow. */
export function noSignal(
  since: number,
  unanswered: boolean,
  lines: string[],
): { screen: HeldScreen; question: string } {
  const text = lines.map((l) => stripControl(l).trimEnd()).filter((l) => /[\p{L}\p{N}]/u.test(l));
  const says = unanswered
    ? "Claude Code did not say that it took the last message, and its screen does not change. The message may not have arrived: look at the session's terminal before sending it again."
    : "Claude Code has said nothing for some minutes, and its screen does not change. It may still be working: look at the session's terminal.";
  return {
    screen: { id: randomUUID(), kind: "no_signal", since, print: "" },
    question: `${says}\n\n${text.slice(-30).join("\n")}`.slice(0, 3000),
  };
}

/** Whether it is the choice of colors, on the one that follows the terminal: an Enter grants nothing. */
export const usualTheme = (lines: string[]): boolean =>
  kindOf(lines) === "theme" &&
  lines.filter((l) => /^\s*\u276f/.test(l)).length === 1 &&
  lines.some((l) => /^\s*\u276f\s*(?:\u2714\s*)?Auto \(match terminal\)\s*$/.test(l));

/** What the person is told of it: the text of a login may carry a code, so it is left out. */
export function sayScreen(kind: string, lines: string[]): string {
  const says = SAYS[kind] ?? SAYS.unknown ?? "";
  if (kind === "login") return says;
  const text = lines.map((l) => stripControl(l).trimEnd()).filter((l) => /[\p{L}\p{N}]/u.test(l));
  return `${says}\n\n${text.join("\n")}`.slice(0, 3000);
}
