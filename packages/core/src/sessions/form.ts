import type { SessionForm } from "@devpit/protocol";
import { stripControl } from "./text.ts";

type FormChoice = SessionForm["options"][number];

/** A form an MCP server asked its person to fill in, as Claude Code's Elicitation hook told it. */
export type FormRequest = {
  server: string;
  message: string;
  /** Its only field, when that is a yes or no. */
  field?: { title: string; description?: string };
  /** What may be answered from the web; none for a form that takes more than a yes or no. */
  options: FormChoice[];
};

/** Such a form as a session's screen shows it. */
export type ShownForm = {
  server: string;
  /** What is drawn between its first line and its buttons. */
  body: string[];
  selected: "field" | "accept" | "decline" | undefined;
};

const MARK = "\u276f";
const HEAD = /^\s*MCP server \u201c(.{1,128})\u201d requests your input\s*$/;
const BUTTONS = /^\s*(\u276f\s*)?Accept\s+(\u276f\s*)?Decline\s*$/;
const FOOT = /\besc to cancel\s*$/;
const MORE = /\s*\u2026 \(\+\d+ more lines?\)\s*$/;

const text = (value: unknown): string =>
  typeof value === "string" ? stripControl(value).trim() : "";

/** What the hook client sent of a form, if whole. */
export function formOf(body: Record<string, unknown>): FormRequest | undefined {
  const server = text(body.server);
  const message = text(body.message);
  if (!server || server.length > 128 || !message) return undefined;
  const { fields } = body;
  const only = body.field as Record<string, unknown> | undefined;
  const title = text(only?.title);
  const description = text(only?.description);
  // Cut, its person could not read here all of what they accept.
  if (body.cut === true || (fields !== 0 && !title)) return { server, message, options: [] };
  if (fields === 0) return { server, message, options: ["accept", "decline"] };
  return {
    server,
    message,
    field: { title, ...(description ? { description } : {}) },
    options: ["accept", "without", "decline"],
  };
}

/** The form at the end of a screen, if one is open there. Screen text is data. */
export function parseForm(screen: string[]): ShownForm | undefined {
  const lines = screen.filter((line) => line.trim());
  if (!FOOT.test(lines.at(-1) ?? "")) return undefined;
  const buttons = BUTTONS.exec(lines.at(-2) ?? "");
  const head = lines.findLastIndex((line) => HEAD.test(line));
  if (!buttons || head < 0) return undefined;
  const body = lines.slice(head + 1, -2);
  // One mark alone says where a key goes: a text may draw another.
  const marked = body.filter((line) => line.includes(MARK)).length;
  const [, accept, decline] = buttons;
  const marks = marked + (accept ? 1 : 0) + (decline ? 1 : 0);
  return {
    server: HEAD.exec(lines[head] ?? "")?.[1] ?? "",
    body,
    selected: marks !== 1 ? undefined : accept ? "accept" : decline ? "decline" : "field",
  };
}

const bare = (value: string) => value.replace(/\s+/g, "");

/** Where the field's own line is, and what it is set to. */
function fieldIn(shown: ShownForm, title: string): { at: number; value: string } | undefined {
  const at = shown.body.findLastIndex((line) => {
    const row = line.replace(MARK, "").trim();
    return row.startsWith(title) && /^\*?:\s+(?:Yes|No|not set)$/.test(row.slice(title.length));
  });
  const value = /:\s+(Yes|No|not set)\s*$/.exec(shown.body[at] ?? "")?.[1];
  return value ? { at, value } : undefined;
}

/** Whether the form on screen is the one that was told: its server, its text and its field. */
export function showsForm(shown: ShownForm, form: FormRequest): boolean {
  if (shown.server !== form.server) return false;
  if (!form.options.length) return true;
  const field = form.field && fieldIn(shown, form.field.title);
  if (form.field && !field) return false;
  const drawn = shown.body.slice(0, field ? field.at : undefined);
  const last = drawn.length - 1;
  const cut = MORE.test(drawn[last] ?? "");
  const said = bare(drawn.join("\n").replace(MORE, ""));
  const whole = bare(form.message);
  return said.length > 0 && (cut ? whole.startsWith(said) : whole === said);
}

/**
 * The one key that brings a form closer to `choice`, `Enter` once it shows that and nothing
 * else; none when what it shows cannot be read. The field is set before its button is chosen.
 */
export function formKey(
  shown: ShownForm,
  form: FormRequest,
  choice: FormChoice,
): "Enter" | "Space" | "Up" | "Down" | "Left" | "Right" | undefined {
  const { selected } = shown;
  if (!selected || !form.options.includes(choice)) return undefined;
  if (choice === "decline")
    return selected === "decline" ? "Enter" : selected === "accept" ? "Right" : "Down";
  if (form.field) {
    const value = fieldIn(shown, form.field.title)?.value;
    if (!value) return undefined;
    if (value !== (choice === "accept" ? "Yes" : "No"))
      return selected === "field" ? "Space" : "Up";
  }
  return selected === "accept" ? "Enter" : selected === "decline" ? "Left" : "Down";
}
