import { withoutEnd } from "./address.ts";
import { decodeEntities } from "./page.ts";

/** Whether a run was given an address. */
type Saw = (address: string) => boolean;

/** What a browser runs, or opens from somewhere else than the web, when it is a link. */
const ELSEWHERE = "(?:file|blob|filesystem|intent|view-source):";
/** `Data: 2026-12-11` is none of these: one names a type first. */
const DATA = String.raw`data:\s*(?:[a-z]+\/|[;,])`;
const STARTS = new RegExp(String.raw`^(?:(?:java|vb)script:|${ELSEWHERE}\S|${DATA})`, "i");
const WITHIN = new RegExp(String.raw`\b(?:(?:java|vb)script:|${ELSEWHERE}|${DATA})\S+`, "gi");
/** How an address of the web starts, and where in a word one does. */
const LEADS = /^(?:https?:(?=\S)|www\.)/i;
const ONE = /https?:(?=\S)|(?<![a-z0-9])www\./i;

/**
 * What a model wrote for one field, safe also where the whole of it becomes a
 * link: a browser reads that past its tabs and line breaks, and takes what
 * follows a blank for more of the address. With `saw`, of a run on the web, no
 * address is in it that the run was not given.
 */
export function safeField(value: string, saw?: Saw): string {
  const written = noReferences(value).trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: what a browser leaves out
  const read = written.replace(/^[\x00-\x20]+|[\t\r\n]+/g, "");
  if (/^[/\\]{2}/.test(read)) return "";
  if (STARTS.test(read)) {
    // A headline about JavaScript is one: with a blank before its colon it runs nowhere.
    const headline = /^((?:java|vb)script): /i.exec(written);
    if (!headline) return "";
    return safeText(`${headline[1]} ${written.slice(headline[0].length - 2)}`, saw);
  }
  if (!saw || !LEADS.test(read)) return safeText(written, saw);
  if (saw(read)) return read;
  const address = withoutEnd(written.split(/\s/, 1)[0] as string);
  return LEADS.test(address) && saw(address) ? address : "";
}

/** A text a model wrote, without what runs as a link and, with `saw`, the addresses it was not given. */
export function safeText(value: string, saw?: Saw): string {
  const text = noReferences(value).replace(WITHIN, "");
  if (!saw) return text;
  return (
    text
      // To a reader of Markdown, all between these is one address, its blanks too.
      .replace(/<(?=\s*[a-z][a-z0-9+.-]*:)/gi, "")
      .replace(/\S+/g, (word) => known(word, saw))
  );
}

/** A word of a text, of whose addresses only those that were given are left. */
function known(word: string, saw: Saw): string {
  // Markdown reads `https\://` as an address.
  if (/\\[^\w\s]/.test(word) && /https?|www/i.test(word)) return "";
  if (!ONE.test(word)) return word;
  // Readers do not agree on whether these end an address.
  const parts = word.split(/(["<>\\[\]]+)/);
  return parts
    .map((part, i) => {
      const from = part.search(ONE);
      if (from < 0) return part;
      const address = part.slice(from);
      const least = withoutEnd(address).length;
      // As it is written, or without some of what may only end the sentence.
      const ends = [0, 1, 2, 3].map((n) => address.length - n).filter((end) => end > least);
      const end = [...ends, least].find((end) => saw(address.slice(0, end)));
      if (end === undefined) return part.slice(0, from);
      // With a blank after it, nobody takes what follows for more of it.
      const after = i < parts.length - 1 ? " " : "";
      return `${part.slice(0, from + end)}${address.slice(end, end + 3)}${after}`;
    })
    .join("");
}

/** A text with its character references read: Markdown reads them too, in an address as well. */
const noReferences = (text: string) =>
  decodeEntities(text).replace(/&(#?[A-Za-z0-9]{1,40});/g, "&$1");
