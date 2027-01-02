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

/** Takes values out of a turn's text before it leaves the computer. */
export class HiddenValues {
  private readonly forms: string[];
  /** The end of a streamed text that may be the start of a value. */
  private held = "";

  /** `keys` are never words of a text, whatever they look like: they are always taken out. */
  constructor(values: string[], keys: string[] = []) {
    this.forms = [
      ...values.flatMap((value) =>
        // A part of what is no word is none either, were it all letters.
        partsOf(value).filter((part) => tellable(part) || (tellable(value) && part.length >= 12)),
      ),
      ...keys.flatMap(partsOf),
    ]
      .flatMap(formsOf)
      .sort((a, b) => b.length - a.length);
  }

  hide(text: string): string {
    return this.forms.reduce((left, form) => left.replaceAll(form, HIDDEN), text);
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
