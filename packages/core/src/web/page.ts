import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { flatten } from "../mcp/data.ts";
import { isPublicAddress } from "./address.ts";

const MAX_REDIRECTS = 5;
const PAGE_MS = 20_000;
/** Of a page as it is read, not as it travels: a small file may open into a huge one. */
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_TEXT = 20_000;
const MAX_LINKS = 40;
const MAX_URL = 2000;

export type Page = {
  /** Where it was in the end, after its redirects. */
  url: string;
  title: string;
  /** When it says it was published, as `YYYY-MM-DD`. */
  published?: string;
  text: string;
  links: { text: string; url: string }[];
  /** There was more of it than is here. */
  cut: boolean;
};

/** Why a page was not opened, in words of the node's own: they quote nothing of it. */
export class PageError extends Error {}

export type PageOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Every address a name has (tests). */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Whether a page may be at an address and port (tests). */
  mayReach?: (address: string, port: number) => boolean;
};

const onWeb = (address: string, port: number) =>
  (port === 80 || port === 443) && isPublicAddress(address);

/** An address as the model or a page gives it, or why it is none a page is at. */
function webAddress(given: string, base?: string): URL {
  const url = given.length <= MAX_URL && URL.canParse(given, base) ? new URL(given, base) : null;
  if (!url) throw new PageError("That is not a web address.");
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new PageError("Only http and https pages can be opened.");
  if (url.username || url.password)
    throw new PageError("An address with a user or a password in it is not opened.");
  url.hash = "";
  return url;
}

/**
 * Opens one page of the web and reads its text. The name is looked up here, all
 * its addresses must be the internet's, and the connection goes to the very one
 * that was checked, so a name cannot answer differently the second time. Each
 * redirect is checked as the first address was. Nothing of the operator's goes
 * with it: no cookie, no proxy of the environment's, no login.
 */
export async function openPage(address: string, options: PageOptions = {}): Promise<Page> {
  const within = AbortSignal.timeout(options.timeoutMs ?? PAGE_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, within]) : within;
  try {
    let url = webAddress(address);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await ask(url, signal, options);
      const status = res.statusCode ?? 0;
      const next = res.headers.location;
      if (status >= 300 && status < 400 && next) {
        res.destroy();
        url = webAddress(next, url.href);
        continue;
      }
      if (status !== 200) {
        res.destroy();
        throw new PageError(`The page answered with the status ${status}.`);
      }
      return await read(url, res, signal);
    }
    throw new PageError("The page redirects too many times.");
  } catch (error) {
    if (error instanceof PageError) throw error;
    if (signal.aborted) throw new PageError("The page took too long.");
    throw new PageError("The page could not be reached.");
  }
}

async function ask(
  url: URL,
  signal: AbortSignal,
  { lookup = (host) => dnsLookup(host, { all: true }), mayReach = onWeb }: PageOptions,
): Promise<http.IncomingMessage> {
  const secure = url.protocol === "https:";
  const port = Number(url.port) || (secure ? 443 : 80);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [{ address: host }] : await waited(lookup(host), signal);
  // One address of a private network among them is enough: which is used is not the name's to say.
  if (!found.length || !found.every((each) => mayReach(each.address, port)))
    throw new PageError("That address is not open to the web, so it is not opened.");
  // IPv4 first: a computer may have no way out over IPv6.
  const at = found.find((each) => isIP(each.address) === 4) ?? (found[0] as { address: string });
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http).request(
      {
        host: at.address,
        port,
        ...(secure && !isIP(host) ? { servername: host } : {}),
        method: "GET",
        path: `${url.pathname}${url.search}`,
        agent: false,
        signal,
        maxHeaderSize: 32 * 1024,
        headers: {
          host: url.host,
          "user-agent": "Mozilla/5.0 (compatible; devpit-node; +https://devpit.app)",
          accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
          "accept-language": "*",
          "accept-encoding": "gzip, deflate, br",
        },
      },
      resolve,
    );
    request.on("error", reject);
    request.end();
  });
}

/** A lookup takes no signal of its own. */
function waited<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new PageError("The page took too long."));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function read(url: URL, res: http.IncomingMessage, signal: AbortSignal): Promise<Page> {
  const kind = (res.headers["content-type"] ?? "text/html").toLowerCase();
  const html = /^(?:text\/html|application\/xhtml\+xml)\b/.test(kind);
  if (!html && !/^text\/plain\b/.test(kind)) {
    res.destroy();
    throw new PageError("It is a file, not a page of text.");
  }
  const { bytes, cut } = await body(res, signal);
  const text = decoded(bytes, kind);
  const page = html
    ? await textOf(text, url)
    : { title: "", text: text.replace(/\r\n?/g, "\n"), links: [] };
  return {
    url: url.href,
    title: page.title,
    ...("published" in page && page.published ? { published: page.published } : {}),
    text: page.text.slice(0, MAX_TEXT),
    links: page.links,
    cut: cut || page.text.length > MAX_TEXT,
  };
}

/** The body, opened when it came packed, up to what is read of a page. */
async function body(
  res: http.IncomingMessage,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; cut: boolean }> {
  const packed = (res.headers["content-encoding"] ?? "identity").toLowerCase().trim();
  const open =
    packed === "gzip" || packed === "x-gzip"
      ? createGunzip()
      : packed === "br"
        ? createBrotliDecompress()
        : packed === "deflate"
          ? createInflate()
          : packed === "identity"
            ? undefined
            : null;
  if (open === null) {
    res.destroy();
    throw new PageError("The page came packed in a way that is not read.");
  }
  const from = open ? res.pipe(open) : res;
  if (open) res.on("error", (error) => open.destroy(error));
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of from as AsyncIterable<Uint8Array>) {
      if (signal.aborted) throw new PageError("The page took too long.");
      parts.push(part.subarray(0, MAX_BYTES - size));
      size += part.length;
      if (size >= MAX_BYTES) break;
    }
  } finally {
    open?.destroy();
    res.destroy();
  }
  return { bytes: Buffer.concat(parts), cut: size >= MAX_BYTES };
}

/** In the character set its header names, else the page, else UTF-8. */
function decoded(bytes: Uint8Array, kind: string): string {
  const start = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
  const named =
    /charset=["']?([\w-]{2,40})/.exec(kind)?.[1] ??
    /<meta[^>]{0,200}charset=["']?([\w-]{2,40})/i.exec(start)?.[1];
  for (const label of [named, "utf-8"]) {
    try {
      if (label) return new TextDecoder(label as Bun.Encoding).decode(bytes);
    } catch {
      // A name no one knows.
    }
  }
  return "";
}

const BLOCKS =
  "p,div,section,article,main,header,footer,aside,li,ul,ol,table,tr,blockquote,pre,figure,figcaption,h1,h2,h3,h4,h5,h6,br,hr,dt,dd,form";
const NOT_TEXT =
  "title,script,style,noscript,template,svg,iframe,object,select,textarea,button,nav";
const DATES =
  'meta[property="article:published_time"],meta[name="date"],meta[name="dc.date"],meta[name="DC.date.issued"],meta[name="pubdate"],meta[name="publishdate"],meta[itemprop="datePublished"],meta[property="og:published_time"]';

/** What a page says to who reads it, where its links go and when it was published. */
async function textOf(
  html: string,
  url: URL,
): Promise<Pick<Page, "title" | "published" | "text" | "links">> {
  let title = "";
  let titled = false;
  let heading = "";
  let text = "";
  let hidden = 0;
  let ld = "";
  let link: { text: string; url: string } | undefined;
  const dates: (string | undefined)[] = [];
  const times: string[] = [];
  const links = new Map<string, string>();
  const keep = (element: HTMLRewriterTypes.Element, done: () => void) => {
    // One with no end of its own closes at once.
    try {
      element.onEndTag(done);
    } catch {
      done();
    }
  };
  const reader = new HTMLRewriter()
    .on("title", {
      text(t) {
        // The first one is the page's: a drawing in it may have its own.
        if (!titled) title += t.text;
        titled ||= t.lastInTextNode || title.length > 1000;
      },
    })
    .on("h1", {
      text(t) {
        if (heading.length < 1000) heading += t.text;
      },
    })
    .on('script[type="application/ld+json"]', {
      text(t) {
        if (ld.length < 200_000) ld += t.text;
        if (t.lastInTextNode) ld += "\n";
      },
    })
    .on(DATES, {
      element(e) {
        dates.push(e.getAttribute("content") ?? undefined);
      },
    })
    .on("time[datetime]", {
      element(e) {
        if (times.length < 1) times.push(e.getAttribute("datetime") ?? "");
      },
    })
    .on(NOT_TEXT, {
      element(e) {
        hidden++;
        keep(e, () => {
          hidden--;
        });
      },
    })
    .on(BLOCKS, {
      element(e) {
        text += "\n";
        if (e.tagName !== "br" && e.tagName !== "hr")
          keep(e, () => {
            text += "\n";
          });
      },
    })
    .on("td,th", {
      element() {
        text += " ";
      },
    })
    .on("a[href]", {
      element(e) {
        const to = decodeEntities(e.getAttribute("href") ?? "");
        if (hidden || !URL.canParse(to, url.href)) return;
        const at = new URL(to, url.href);
        at.hash = "";
        if (!/^https?:$/.test(at.protocol) || at.username || at.href.length > MAX_URL) return;
        const mine = { text: "", url: at.href };
        link = mine;
        keep(e, () => {
          const said = flatten(decodeEntities(mine.text)).slice(0, 200);
          if (
            said.length > 3 &&
            at.href !== url.href &&
            !links.has(at.href) &&
            links.size < MAX_LINKS
          )
            links.set(at.href, said);
          if (link === mine) link = undefined;
        });
      },
    })
    // Of the document: a page need not write its `body`.
    .onDocument({
      text(t) {
        if (hidden) return;
        text += t.text;
        if (link && link.text.length < 400) link.text += t.text;
      },
    });
  await reader.transform(new Response(html)).text();
  const published = [...dates, ...datesOf(ld), ...times].map(day).find(Boolean);
  return {
    title: flatten(decodeEntities(title || heading)).slice(0, 300),
    ...(published ? { published } : {}),
    text: decodeEntities(text).split("\n").map(flatten).filter(Boolean).join("\n"),
    links: [...links].map(([at, said]) => ({ text: said, url: at })),
  };
}

/** The first dates of publication in a page's JSON-LD, however it is nested. */
const datesOf = (ld: string) =>
  [...ld.matchAll(/"datePublished"\s*:\s*"([^"]{4,40})"/g)].slice(0, 3).map((m) => m[1]);

/** `YYYY-MM-DD` of a date as pages write it for programs. */
function day(said: string | undefined): string | undefined {
  const at = /^\s*(\d{4})-(\d{2})-(\d{2})/.exec(said ?? "");
  if (!at || !Number.isFinite(Date.parse(`${at[1]}-${at[2]}-${at[3]}`))) return undefined;
  return `${at[1]}-${at[2]}-${at[3]}`;
}

const NAMED: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  hellip: "…",
  bull: "•",
  middot: "·",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  pound: "£",
  deg: "°",
  ordf: "ª",
  ordm: "º",
  szlig: "ß",
  oslash: "ø",
  Oslash: "Ø",
  aelig: "æ",
  AElig: "Æ",
};
const MARKS: Record<string, string> = {
  acute: "́",
  grave: "̀",
  circ: "̂",
  tilde: "̃",
  uml: "̈",
  cedil: "̧",
  ring: "̊",
};

/** Character references as their characters; one that is not known stays as it is. */
export function decodeEntities(text: string): string {
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z]{2,10}));/g,
    (as, dec, hex, name) => {
      if (name) {
        const marked = /^([A-Za-z])(acute|grave|circ|tilde|uml|cedil|ring)$/.exec(name);
        return (
          NAMED[name] ??
          (marked ? `${marked[1]}${MARKS[marked[2] as string]}`.normalize("NFC") : as)
        );
      }
      const code = dec ? Number(dec) : Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code)
        : as;
    },
  );
}
