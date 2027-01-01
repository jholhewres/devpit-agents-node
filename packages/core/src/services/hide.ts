import { formsOf } from "../hide-values.ts";

const HIDDEN = "[hidden]";
/** How a text writes one character by another way: a URL, JSON, a program or a page of the web. */
const WRITTEN = new RegExp(
  [
    String.raw`(?:%u00|%|\\u00|\\x|\\u\{0{0,4}|&#x0{0,8})([0-9a-f]{2})(?:\}|;)?`,
    String.raw`&#0{0,8}([0-9]{2,3});?`,
    String.raw`\\([0-3][0-7]{2})`,
    String.raw`&(amp|lt|gt|quot|apos|sol|plus|equals);`,
    String.raw`\\(["'/\\])`,
    String.raw`\0`,
  ].join("|"),
  "gi",
);
const NAMED: Record<string, string> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", sol: "/", plus: "+", equals: "=" },
};
/** How many times one may be written inside another. */
const DEPTH = 3;
/** The most characters one of a key takes, written in all those ways. */
const WIDEST = 40;

type Read = {
  text: string /** Where each of its characters starts in the first text. */;
  at: Uint32Array;
};

/** A text with what it writes another way undone once; undefined when there is none. */
function undone({ text, at }: Read): Read | undefined {
  const parts: string[] = [];
  const next = new Uint32Array(text.length + 1);
  let [size, last] = [0, 0];
  const keep = (to: number) => {
    parts.push(text.slice(last, to));
    next.set(at.subarray(last, to), size);
    size += to - last;
  };
  for (const found of text.matchAll(WRITTEN)) {
    keep(found.index);
    const [whole, hex, decimal, octal, name, escaped] = found;
    const code = hex ? Number.parseInt(hex, 16) : octal ? Number.parseInt(octal, 8) : decimal;
    const one = code
      ? String.fromCharCode(Number(code))
      : name
        ? (NAMED[name.toLowerCase()] ?? "")
        : (escaped ?? "");
    if (one) {
      parts.push(one);
      next[size++] = at[found.index] as number;
    }
    last = found.index + whole.length;
  }
  if (!last) return undefined;
  keep(text.length);
  next[size] = at[text.length] as number;
  return { text: parts.join(""), at: next.subarray(0, size + 1) };
}

/**
 * Takes a key out of what a service answered, before any of it is cut; the rest stays to the
 * letter. Of an answer that did not come whole, the end goes too: a key may begin in it.
 */
export function hideKey(key: string, text: string, cut = false): string {
  const forms = formsOf(key);
  // In place, and not in a lower-case copy: some letters grow in lower case, and move the rest.
  const hex = new RegExp(Buffer.from(key).toString("hex"), "gi");
  const places: [from: number, to: number][] = [];
  const found = (read: Read, from: number, length: number) =>
    places.push([read.at[from] as number, read.at[from + length] as number]);
  let read: Read | undefined = {
    text,
    at: Uint32Array.from({ length: text.length + 1 }, (_, i) => i),
  };
  for (let depth = 0; read && depth <= DEPTH; depth++) {
    for (const form of forms)
      for (let i = read.text.indexOf(form); i >= 0; i = read.text.indexOf(form, i + form.length))
        found(read, i, form.length);
    for (const { index, 0: whole } of read.text.matchAll(hex)) found(read, index, whole.length);
    read = undone(read);
  }
  const end = cut ? Math.max(0, text.length - WIDEST * key.length) : text.length;
  let clean = "";
  let last = 0;
  for (const [from, to] of places.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (from >= last) clean += text.slice(last, Math.min(from, end)) + (from < end ? HIDDEN : "");
    last = Math.max(last, to);
  }
  return clean + text.slice(last, Math.max(last, end));
}
