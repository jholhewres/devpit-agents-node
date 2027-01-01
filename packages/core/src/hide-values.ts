import type { TurnEvent } from "@devpit/protocol";

const HIDDEN = "***";
/** Shorter, it may be any word of the text. */
const SHORTEST = 12;

/** Whether a value cannot be taken for a word, a number or a path of an ordinary text. */
export const tellable = (value: string): boolean =>
  value.length >= SHORTEST &&
  !/^[/~]|^[A-Za-z]:[\\/]|^https?:/.test(value) &&
  (value.length >= 32 || (/\d/.test(value) && /[A-Za-z]/.test(value)));

/** A value as it is and as base64, a URL and JSON write it. */
export function writtenAs(value: string): string[] {
  const base64 = Buffer.from(value).toString("base64");
  return [
    ...new Set([
      value,
      encodeURIComponent(value),
      JSON.stringify(value).slice(1, -1),
      base64,
      base64.replace(/=+$/, ""),
      base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
    ]),
  ].sort((a, b) => b.length - a.length);
}

/** Takes values out of a turn's text before it leaves the computer. */
export class HiddenValues {
  private readonly forms: string[];
  /** The end of a streamed text that may be the start of a value. */
  private held = "";

  constructor(values: string[]) {
    this.forms = values
      .filter(tellable)
      .flatMap(writtenAs)
      .sort((a, b) => b.length - a.length);
  }

  hide(text: string): string {
    return this.forms.reduce((left, form) => left.replaceAll(form, HIDDEN), text);
  }

  private deep(value: unknown): unknown {
    if (typeof value === "string") return this.hide(value);
    if (Array.isArray(value)) return value.map((each) => this.deep(each));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.hide(k), this.deep(v)]));
  }

  /** What to send in place of an event: a piece of text waits while it may begin a value. */
  event(event: TurnEvent): TurnEvent[] {
    if (!this.forms.length) return [event];
    if (event.kind === "text_delta") {
      const text = this.hide(this.held + event.text);
      const keep = this.startOfOne(text);
      this.held = text.slice(text.length - keep);
      const ready = text.slice(0, text.length - keep);
      return ready ? [{ ...event, text: ready }] : [];
    }
    const rest: TurnEvent[] = this.held ? [{ kind: "text_delta", text: this.held }] : [];
    this.held = "";
    if (event.kind === "text" || event.kind === "tool_result")
      return [...rest, { ...event, text: this.hide(event.text) }];
    if (event.kind === "tool_use")
      return [...rest, { ...event, input: this.deep(event.input) as typeof event.input }];
    return [...rest, event];
  }

  private startOfOne(text: string): number {
    for (let size = Math.min(text.length, (this.forms[0]?.length ?? 1) - 1); size > 0; size--) {
      const end = text.slice(text.length - size);
      if (this.forms.some((form) => form.length > size && form.startsWith(end))) return size;
    }
    return 0;
  }
}
