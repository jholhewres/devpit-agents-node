import { formsOf } from "../hide-values.ts";

const HIDDEN = "[hidden]";
/** How a text writes one character by another way: a URL, JSON, a program or a page of the web. */
const WRITTEN =
  /%([0-9a-f]{2})|\\u00([0-9a-f]{2})|\\x([0-9a-f]{2})|&#x0{0,4}([0-9a-f]{2});|&#0{0,4}([0-9]{2,3});|&(amp|lt|gt|quot|apos|sol|plus|equals);|\\(["'/\\])|\0/gi;
const NAMED: Record<string, string> = {
  ...{ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", sol: "/", plus: "+", equals: "=" },
};
/** How many times one may be written inside another. */
const DEPTH = 3;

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
    const [whole, percent, u, x, entity, decimal, name, escaped] = found;
    const code = percent ?? u ?? x ?? entity;
    const one = code
      ? String.fromCharCode(Number.parseInt(code, 16))
      : decimal
        ? String.fromCharCode(Number(decimal))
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
  const hex = Buffer.from(key).toString("hex");
  const places: [from: number, to: number][] = [];
  const look = (read: Read, within: string, form: string) => {
    for (let i = within.indexOf(form); i >= 0; i = within.indexOf(form, i + form.length))
      places.push([read.at[i] as number, read.at[i + form.length] as number]);
  };
  let read: Read | undefined = {
    text,
    at: Uint32Array.from({ length: text.length + 1 }, (_, i) => i),
  };
  for (let depth = 0; read && depth <= DEPTH; depth++) {
    for (const form of forms) look(read, read.text, form);
    look(read, read.text.toLowerCase(), hex);
    read = undone(read);
  }
  const end = cut ? Math.max(0, text.length - 12 * key.length) : text.length;
  let clean = "";
  let last = 0;
  for (const [from, to] of places.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (from >= last) clean += text.slice(last, Math.min(from, end)) + (from < end ? HIDDEN : "");
    last = Math.max(last, to);
  }
  return clean + text.slice(last, Math.max(last, end));
}
