import { isIP } from "node:net";
import { ADDRESSES, withoutEnd } from "./address.ts";

/**
 * What a NanoBot's run writes, made safe to show by what it is, not by looking
 * for bad addresses in it. A text is plain text: no character that begins a
 * link, an image, HTML or a character reference is left, nor a word that reads
 * as an address. An address is only in a field `link`, and only one the run was
 * given, written as it was given: never the model's own spelling of it.
 */

/** The field of an item that holds an address; every other one is text. */
export const LINK_FIELD = "link";
/** Longer than any address there is use for. */
const MAX_ADDRESS = 2000;

/**
 * What begins a link, an image, HTML or a reference in Markdown or HTML, with
 * what takes its place: none of these does, and none joins two words into one.
 */
const SYNTAX: Record<string, string> = {
  "[": "(",
  "]": ")",
  "<": "‹",
  ">": "›",
  "&": "+",
  "\\": " ",
};
/** What is not seen, or ends a line; joiners stay, as some scripts and emoji need them. */
const UNSEEN = /(?![‌‍])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** The last label of a site's name, as readers of text take one. */
const TLD = String.raw`(?:\p{L}{2,63}|xn--[a-z0-9-]{1,59})`;
/** What a reader of text may take for a letter of a name: all but blanks and punctuation (`+` and emoji are). */
const LETTER = String.raw`[^\s\p{P}<>|\uff5c]`;
const LABEL = String.raw`(?:${LETTER}|[-_])`;
/**
 * A word a reader of Markdown, or one that finds links in text, may take for an
 * address: with `//`, `:/` or `www.` in it, or a site with anything
 * after a `/`, `?`, `#` or `:`.
 */
const ADDRESS_WORD = new RegExp(
  String.raw`\/\/|:\/|www\d{0,3}\.|${LETTER}\.${TLD}(?:\/|[?#:](?=\S))`,
  "iu",
);
/**
 * A name of three labels or more: its first ones could carry anything to
 * whoever answers for the rest, by a click, a preview or a look-up of the name.
 * A name of two labels stays (`Node.js`).
 */
const LONG_NAME = new RegExp(String.raw`(?<!${LABEL})(?:${LABEL}+\.){2,}${TLD}`, "iu");
/** A mail address and nothing else, which readers of text make a mail link of, if any. */
const MAIL = new RegExp(
  String.raw`^[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+${TLD}$`,
  "u",
);
/** What a sentence puts around a word. */
const AROUND = /^[("'\u2039\u00ab]+|[)"'\u203a\u00bb.,;:!?]+$/gu;

/**
 * Whether a word reads as an address. A mail address stays, whatever its site,
 * unless what is before its `@` is a long name: a reader that does not know the
 * mail's site links that instead.
 */
function readsAsAddress(word: string): boolean {
  if (ADDRESS_WORD.test(word)) return true;
  if (!LONG_NAME.test(word)) return false;
  const mail = word.replace(AROUND, "");
  return !MAIL.test(mail) || LONG_NAME.test(mail.slice(0, mail.lastIndexOf("@")));
}
/** A scheme with no slashes (`mailto:x`, `http:1.2.3.4`): a blank after it, and it is a word. `10:30` stays. */
const SCHEME = /(\p{L}):(?=\S)/gu;

/**
 * A text a model wrote, as plain text: one line, or with `lines` its line
 * breaks kept. Cleaning it again changes nothing. `taken` hears of each word
 * left out for reading as an address.
 */
export function plainText(text: string, lines = false, taken?: () => void): string {
  const seen = (lines ? text.replace(/\r\n?/g, "\n") : text).replace(UNSEEN, (char) =>
    lines && char === "\n" ? char : " ",
  );
  const words = seen
    .replace(/[[\]<>&\\]/g, (char) => SYNTAX[char] ?? " ")
    .replace(/\S+/g, (word) => {
      if (!readsAsAddress(word)) return word;
      taken?.();
      return "";
    })
    .replace(SCHEME, "$1: ");
  if (!lines) return words.replace(/\s+/g, " ").trim();
  return words
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** What ends a Markdown destination, or begins an image in one, as its escape: the same to a server. */
const escaped = (text: string) =>
  text.replace(/[()[\]!'*`\\]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** An address as a URL reads it, `www.` ones of the web too; none when it is not one. */
function urlOf(address: string): URL | undefined {
  const given = /^www\./i.test(address) ? `https://${address}` : address;
  return given.length <= MAX_ADDRESS && URL.canParse(given) ? new URL(given) : undefined;
}

/**
 * One address whatever its scheme, its fragment or a slash at its end; none when
 * it is no address, or has a user in it, for which one is easily taken.
 */
export function plain(address: string): string | undefined {
  const url = urlOf(address);
  if (!url?.host || url.username || url.password) return undefined;
  const { host, pathname, search } = url;
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === "/") end--;
  return `${host}${escaped(pathname.slice(0, end))}${escaped(search)}`;
}

/** Whether two addresses are one, written alike but for their fragment. */
export function sameAddress(one: string, other: string): boolean {
  const [a, b] = [urlOf(one), urlOf(other)];
  if (!a || !b) return false;
  a.hash = "";
  b.hash = "";
  return a.href === b.href;
}

/** Of what a model sent, as much as is read for the sites it names. */
const MAX_ASKED = 16 * 1024;
/** What is no part of a site's name, however it is spelled: its dots may be fullwidth or ideographic. */
const NOT_NAME = /[^\p{L}\p{N}\p{M}.\-\u3002\uff0e\uff61]+/u;

/**
 * The sites named in what a model sent to a service, as a URL reads them: an
 * answer may repeat them, with what the model put after them.
 */
export class Asked {
  private readonly sites = new Set<string>();
  /** It sent more than is read: no answer gives an address. */
  private over = false;

  add(text: string): void {
    if (text.length > MAX_ASKED) this.over = true;
    if (this.over) return;
    let read = text;
    try {
      read = decodeURIComponent(text);
    } catch {}
    // As an answer is read, and every run of what may be a name, wherever it is in a word.
    const named = [...`${text} ${read}`.matchAll(ADDRESSES)].map(([written]) => urlOf(written));
    for (const run of `${text} ${read}`.split(NOT_NAME)) named.push(urlOf(`http://${run}`));
    for (const url of named)
      for (const site of domainsOf(url?.hostname ?? "")) this.sites.add(site);
  }

  /** Whether an answer's address may repeat what was sent: on a site named, or at a bare IP address. */
  names(address: string): boolean {
    const host = urlOf(address)?.hostname ?? "";
    return (
      this.over ||
      isIP(host.replace(/^\[|\]$/g, "")) !== 0 ||
      domainsOf(host).some((site) => this.sites.has(site))
    );
  }
}

/** A site's name and the names it is under, down to two labels; `a.example.` is `a.example`. */
function domainsOf(host: string): string[] {
  if (!host) return [];
  const labels = host.replace(/\.$/, "").split(".");
  return labels.slice(0, Math.max(1, labels.length - 1)).map((_, i) => labels.slice(i).join("."));
}

/** The addresses a run was given, each kept as it was first given. */
export class Given {
  private readonly all = new Map<string, string>();

  add(address: string): void {
    const key = plain(address);
    if (key && !this.all.has(key)) this.all.set(key, address);
  }

  /** Every address of the web in a text that the model did not write, but those `unless` names. */
  addIn(text: string, unless?: (address: string) => boolean): void {
    for (const [written] of text.matchAll(ADDRESSES))
      for (const address of [written, withoutEnd(written)]) {
        if (plain(address) === undefined || unless?.(address)) continue;
        this.add(address);
      }
  }

  /** The address as it was given, when it was. */
  get(address: string): string | undefined {
    const key = plain(address);
    return key === undefined ? undefined : this.all.get(key);
  }
}

/** An address the run was given, as a link of the web that no Markdown destination ends early; none when it is not one. */
function asLink(address: string): string | undefined {
  const url = urlOf(address);
  if (url?.protocol !== "http:" && url?.protocol !== "https:") return undefined;
  return `${url.origin}${escaped(`${url.pathname}${url.search}${url.hash}`)}`;
}

/**
 * The value of a field `link`: the address the model names in it as the run
 * was given it, or "" when it was given none such.
 */
export function linkField(value: string, given?: (address: string) => string | undefined): string {
  const [first = ""] = value.trim().split(/\s/, 1);
  if (!given || !first) return "";
  for (const each of [first, withoutEnd(first)]) {
    const original = given(each);
    const link = original === undefined ? undefined : asLink(original);
    if (link) return link;
  }
  return "";
}

/** Every text in a JSON value, its names too, however deep. */
export function textsIn(value: unknown): string[] {
  const texts: string[] = [];
  const left = [value];
  while (left.length) {
    const each = left.pop();
    if (typeof each === "string") texts.push(each);
    else if (Array.isArray(each)) for (const inner of each) left.push(inner);
    else if (typeof each === "object" && each !== null)
      for (const [name, inner] of Object.entries(each)) {
        texts.push(name);
        left.push(inner);
      }
  }
  return texts;
}
