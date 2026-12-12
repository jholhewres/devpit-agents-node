import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { pipeline } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { flatten } from "../mcp/data.ts";
import { isPublicAddress, ownNetworks } from "./address.ts";

const MAX_REDIRECTS = 5;
const PAGE_MS = 20_000;
/** Of a page as it is read, not as it travels: a small file may open into a huge one. */
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_TEXT = 20_000;
/** Of the text with the blanks the page is laid out with. */
const MAX_RAW = 400_000;
/** Far more than the text that is kept takes: past it the rest of the page is left. */
const MAX_ELEMENTS = 20_000;
/** What reading one may take of the node, in ms: a page that takes more was made to. */
const MAX_WORK_MS = 500;
/** Read at once: what a page made to be slow may hold the node with. */
const SLICE = 2 * 1024;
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
export class PageError extends Error {
  constructor(
    message: string,
    /** It is at an address the node opens for nobody. */
    readonly closed = false,
  ) {
    super(message);
  }
}

export type PageOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** The address the internet sees this computer at, when it is known: no page is opened there. */
  outside?: string;
  /** Whether a redirect may lead to an address; without it, to any of the web's. */
  mayGo?: (address: string) => boolean;
  /** Every address a name has (tests). */
  lookup?: (host: string) => Promise<{ address: string }[]>;
  /** Whether a page may be at an address and port (tests). */
  mayReach?: (address: string, port: number) => boolean;
};

/** Whether a page may be at an address and port, as far as this computer's networks go. */
function onWeb(outside?: string): (address: string, port: number) => boolean {
  const own = ownNetworks(outside);
  return (address, port) => (port === 80 || port === 443) && isPublicAddress(address, own);
}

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
        if (options.mayGo?.(url.href) === false)
          throw new PageError("The page sends on to another site, which is not opened.");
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
  {
    lookup = (host) => dnsLookup(host, { all: true }),
    outside,
    mayReach = onWeb(outside),
  }: PageOptions,
): Promise<http.IncomingMessage> {
  const secure = url.protocol === "https:";
  const port = Number(url.port) || (secure ? 443 : 80);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [{ address: host }] : await waited(lookup(host), signal);
  // One address of a private network among them is enough: which is used is not the name's to say.
  if (!found.length || !found.every((each) => mayReach(each.address, port)))
    throw new PageError("That address is not open to the web, so it is not opened.", true);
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
  const open = unpacking(res.headers["content-encoding"]);
  if ((!html && !/^text\/plain\b/.test(kind)) || open === null) {
    res.destroy();
    throw new PageError(
      open === null
        ? "The page came packed in a way that is not read."
        : "It is a file, not a page of text.",
    );
  }
  const body = new Body(res, open, signal);
  try {
    const texts = decoded(body.slices(), kind);
    const page = html ? await textOf(texts, url) : await plainText(texts);
    return {
      ...page,
      url: url.href,
      text: page.text.slice(0, MAX_TEXT),
      cut: page.cut || body.cut || page.text.length > MAX_TEXT,
    };
  } finally {
    body.close();
  }
}

/** What opens a body packed this way; undefined for one that is not, null for a way not known. */
function unpacking(encoding: string | undefined) {
  switch ((encoding ?? "identity").toLowerCase().trim()) {
    case "identity":
      return undefined;
    case "gzip":
    case "x-gzip":
      return createGunzip();
    case "br":
      return createBrotliDecompress();
    case "deflate":
      return createInflate();
    default:
      return null;
  }
}

/** A page's bytes as they come, unpacked, up to what is read of one. */
class Body {
  /** It had more than is read. */
  cut = false;

  constructor(
    private readonly res: http.IncomingMessage,
    private readonly open: NonNullable<ReturnType<typeof unpacking>> | undefined,
    private readonly signal: AbortSignal,
  ) {}

  /** A little at a time, with the node free to do other work in between. */
  async *slices(): AsyncGenerator<Uint8Array> {
    const { res, open, signal } = this;
    // A body that stops halfway ends what unpacks it too, which would wait for the rest.
    if (open) pipeline(res, open, () => {});
    const from = (open ?? res) as AsyncIterable<Uint8Array>;
    let size = 0;
    for await (const part of from) {
      for (let at = 0; at < part.length; at += SLICE) {
        if (signal.aborted) throw new PageError("The page took too long.");
        const slice = part.subarray(at, at + SLICE);
        size += slice.length;
        this.cut = size > MAX_BYTES;
        if (this.cut) return;
        yield slice;
        await new Promise(setImmediate);
      }
    }
  }

  close(): void {
    this.open?.destroy();
    this.res.destroy();
  }
}

/** Its text, in the character set its header names, else the page's start, else UTF-8. */
async function* decoded(slices: AsyncIterable<Uint8Array>, kind: string): AsyncGenerator<string> {
  let decoder: TextDecoder | undefined;
  for await (const slice of slices) {
    if (!decoder) {
      const start = new TextDecoder("latin1").decode(slice.subarray(0, 2048));
      const named =
        /charset=["']?([\w-]{2,40})/.exec(kind)?.[1] ??
        /<meta[^>]{0,200}charset=["']?([\w-]{2,40})/i.exec(start)?.[1];
      try {
        decoder = new TextDecoder((named ?? "utf-8") as Bun.Encoding);
      } catch {
        // A name no one knows.
        decoder = new TextDecoder();
      }
    }
    yield decoder.decode(slice, { stream: true });
  }
}

type Read = Omit<Page, "url">;

async function plainText(texts: AsyncIterable<string>): Promise<Read> {
  let text = "";
  for await (const more of texts) {
    text += more;
    if (text.length > MAX_TEXT * 2) break;
  }
  return { title: "", text: text.replace(/\r\n?/g, "\n"), links: [], cut: false };
}

const BLOCKS =
  "p,div,section,article,main,header,footer,aside,li,ul,ol,table,tr,blockquote,pre,figure,figcaption,h1,h2,h3,h4,h5,h6,br,hr,dt,dd,form";
const NOT_TEXT =
  "title,script,style,noscript,template,svg,iframe,object,select,textarea,button,nav";
const DATES =
  'meta[property="article:published_time"],meta[name="date"],meta[name="dc.date"],meta[name="DC.date.issued"],meta[name="pubdate"],meta[name="publishdate"],meta[itemprop="datePublished"],meta[property="og:published_time"]';

/** What a page says to who reads it, where its links go and when it was published. */
async function textOf(html: AsyncIterable<string>, url: URL): Promise<Read> {
  let title = "";
  let titled = false;
  let heading = "";
  let text = "";
  let hidden = 0;
  let elements = 0;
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
    .on("*", {
      element() {
        elements++;
      },
    })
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
        if (hidden || text.length > MAX_RAW) return;
        text += t.text;
        if (link && link.text.length < 400) link.text += t.text;
      },
    });
  const parts = html[Symbol.asyncIterator]();
  let from = 0;
  let work = 0;
  const tooMuch = () => elements > MAX_ELEMENTS || work > MAX_WORK_MS;
  const given = new ReadableStream({
    async pull(controller) {
      // It asks for more once it is done with what it got.
      if (from) work += performance.now() - from;
      try {
        const next = await parts.next();
        from = performance.now();
        if (next.done || tooMuch()) controller.close();
        else controller.enqueue(new TextEncoder().encode(next.value));
      } catch (error) {
        controller.error(error);
      }
    },
  });
  // Nothing of what it writes is wanted: only what its handlers saw.
  const written = reader.transform(new Response(given)).body?.getReader();
  while (written && !(await written.read()).done);
  const published = [...dates, ...datesOf(ld), ...times].map(day).find(Boolean);
  return {
    title: flatten(decodeEntities(title || heading)).slice(0, 300),
    ...(published ? { published } : {}),
    text: decodeEntities(text).split("\n").map(flatten).filter(Boolean).join("\n"),
    links: [...links].map(([at, said]) => ({ text: said, url: at })),
    cut: tooMuch() || text.length > MAX_RAW,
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
