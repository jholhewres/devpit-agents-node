import type { TurnEvent } from "@devpit/protocol";
import { partsOf, tellable } from "./secret-parts.ts";

const HIDDEN = "***";
/** A value as others write it: as a URL or JSON does, in hex, and in base64 wherever it starts. */
export function formsOf(value: string): string[] {
  const bytes = Buffer.from(value);
  const base64 = [0, 1, 2].map((before) => {
    const text = Buffer.concat([Buffer.alloc(before), bytes]).toString("base64");
    // Its first and last letters also hold bits of what stands beside it.
    const from = Math.ceil((before * 8) / 6);
    return text.slice(from, Math.floor(((before + bytes.length) * 8) / 6));
  });
  const url = encodeURIComponent(value);
  const hex = bytes.toString("hex");
  return [
    ...new Set([
      ...[value, url, url.replace(/%../g, (one) => one.toLowerCase())],
      JSON.stringify(value).slice(1, -1),
      ...[hex, hex.toUpperCase()],
      ...[bytes.toString("base64"), bytes.toString("base64url")],
      ...base64,
      ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
    ]),
  ].sort((a, b) => b.length - a.length);
}

/** A form in any letter case: many services take a key in capitals too. */
export const anyCase = (form: string) =>
  new RegExp(form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"), "gi");

/** Less of a key than this opens nothing, and may be the end of any text. */
const TELLS = 6;

/** Takes values out of a turn's text before it leaves the computer. */
export class HiddenValues {
  private readonly forms: string[];
  private readonly found: RegExp[];
  /** How a form may begin. */
  private readonly starts: Set<string>;
  /** The end of a streamed text that may be the start of a value, as it came. */
  private held = "";

  /** `keys` are never words of a text, whatever they look like: they are always taken out. */
  constructor(values: string[], keys: string[] = []) {
    const parts = [
      ...values.flatMap((value) =>
        // A part of what is no word is none either, were it all letters.
        partsOf(value).filter((part) => tellable(part) || (tellable(value) && part.length >= 12)),
      ),
      ...keys.flatMap(partsOf),
    ];
    const forms = [...new Set(parts.flatMap(formsOf))].sort((a, b) => b.length - a.length);
    this.forms = [...new Set(forms.map((form) => form.toLowerCase()))];
    this.found = this.forms.map(anyCase);
    this.starts = new Set(this.forms.map((form) => form[0] ?? ""));
  }

  /** Where values stand, those that touch or cross as one: no piece between them is left. */
  private places(text: string): [from: number, to: number][] {
    const all: [number, number][] = [];
    const low = text.toLowerCase();
    // Some letters grow in lower case, and move what comes after them.
    const same = low.length === text.length;
    for (const [at, form] of this.forms.entries()) {
      if (same)
        for (let i = low.indexOf(form); i >= 0; i = low.indexOf(form, i + form.length))
          all.push([i, i + form.length]);
      else
        for (const { index, 0: it } of text.matchAll(this.found[at] as RegExp))
          all.push([index, index + it.length]);
    }
    all.sort(([a], [b]) => a - b);
    const joined: [number, number][] = [];
    for (const [from, to] of all) {
      const last = joined.at(-1);
      if (last && from < last[1]) last[1] = Math.max(last[1], to);
      else joined.push([from, to]);
    }
    return joined;
  }

  hide(text: string): string {
    let clean = "";
    let last = 0;
    for (const [from, to] of this.places(text)) {
      clean += text.slice(last, from) + HIDDEN;
      last = to;
    }
    return clean + text.slice(last);
  }

  /** Whether any of it holds a value. */
  holds(value: unknown): boolean {
    return !Bun.deepEquals(this.deep(value), value);
  }

  /** Every text in a value, its names too. */
  deep(value: unknown): unknown {
    if (typeof value === "string") return this.hide(value);
    if (Array.isArray(value)) return value.map((each) => this.deep(each));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.hide(k), this.deep(v)]));
  }

  /** What to send in place of an event: a piece of text waits while it may begin a value. */
  event(event: TurnEvent): TurnEvent[] {
    if (!this.forms.length) return [event];
    if (event.kind === "text_delta") {
      if (!event.text) return [event];
      const text = this.held + event.text;
      const from = this.startOfOne(text);
      this.held = text.slice(from);
      const ready = this.hide(text.slice(0, from));
      return ready ? [{ ...event, text: ready }] : [];
    }
    if (event.kind === "text") {
      // The whole text comes: what was held goes on no more, and may be most of a value.
      const { held } = this;
      this.held = "";
      const rest = held.length < TELLS ? held : HIDDEN;
      const whole = { ...event, text: this.hide(event.text) };
      return rest ? [{ kind: "text_delta", text: rest }, whole] : [whole];
    }
    // Any other may come amid a text, which goes on after it: what is held stays so.
    if (event.kind === "tool_result") return [{ ...event, text: this.hide(event.text) }];
    if (event.kind === "tool_use")
      return [{ ...event, input: this.deep(event.input) as typeof event.input }];
    return [event];
  }

  /** From where on a text may be the start of a value, or its end when nowhere. */
  private startOfOne(text: string): number {
    let from = Math.max(0, text.length - (this.forms[0]?.length ?? 1) + 1);
    for (; from < text.length; from++) {
      if (!this.starts.has((text[from] ?? "").toLowerCase())) continue;
      const end = text.slice(from).toLowerCase();
      if (this.forms.some((form) => form.length > end.length && form.startsWith(end))) break;
    }
    // One that is whole already, and goes on past there, waits with it.
    for (const [start, to] of this.places(text)) if (start < from && to > from) from = start;
    return from;
  }
}
