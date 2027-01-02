import type { ServiceCallAsked } from "@devpit/protocol";
import { namesWrite } from "../mcp/connections.ts";

/*
 * Which calls go without a click. No list holds every word of a write, so the shape decides: a GET
 * is free only when its path plainly names things to look at, and each part of its query says how
 * to look at them. What is not plain asks. The words below only take away from that.
 */

/** What reads as an erasure or as several calls in one. */
const ERASES =
  /delete|remove|destroy|purge|erase|wipe|truncate|terminate|revoke|flush|rebuild|trash|prune|(?<!un|nu)clear(?![a-z])|(?<!s|over)kill(?![a-z])|(?<!p)reset(?![a-z])|empty(?![a-z])|cleanup|(?<![a-z])(?:clear(?!ance|ed|er|est|ing|ly)|empty(?!ing|set|state|string)|kill(?!ed|er|ing|s(?![a-z]))|(?:uninstall|unlink)(?!ed|ing)|reset(?!s?(?:at|by|on)|s(?![a-z])|ted|table)|h?del(?![a-z])|drop(?!down|box|lets?(?![a-z])|ped(?![a-z]))|batch|bulk)/;
/** What was erased is only looked at, in a read: `include_deleted`, `deletedAt`, `status=terminated`. */
const ERASED =
  /(?<![a-z])(?:include|with|show|only|is|has|hide|exclude|not)?(?:deleted|deletions?|removed|removals?|destroyed|purged|erased|wiped|truncated|terminated|revoked|trashed|pruned|flushed|rebuilt|batches)(?:at|by|on|since|before|after|until)?(?![a-z])/g;
/** More words of a write, and those that start a name run together: `/reboot`, `/createuser`. */
const ACTS =
  /(?<![a-z])(?:reboot|shutdown|restart|refund|suspend|send|create|update|insert|publish|cancel|approve|transfer|enable|disable|toggle|reset|start|stop|flush|rotate|trigger|execute|invoke|activate|deactivate|register|subscribe|unsubscribe|import|install|uninstall|upload|assign|archive|restore|rollback|renew|regenerate|ban|kick|block|unblock|lock|unlock)(?!(?:s|e?rs?|(?:le|re|e)?d(?:at|by|on|since|before|after|until)?|l?ations?)(?![a-z]))/;
/** Things, alone or many. Any other word may be an order, and asks. */
const THINGS = new Set(
  `access account action activity address admin alarm alias analytics app application area article
  artifact asset auth availability badge balance balancer bank billing blob board body booking
  box branch brand bucket budget business calendar campaign card cart case cashflow catalog
  category cell certificate channel chart chat child city class client cloud cluster code
  collaborator collection column comment company compare component condition config
  configuration connection container content context contract conversation cookie cost country
  coupon course credential cron currency current custom customer d1 daily dashboard data
  database dataset date day deal delivery department deployment destination detail device diff
  digest dimension directory dns document domain droplet early employee endpoint entity entry
  environment error event expense experiment external feature fee field firewall firmware
  floating folder follower font forecast form function game gateway general geo git global gmail
  goal graph group guest guide head header health healthz heartbeat help history holiday home
  hour hourly icon identity image inbox incident index info initiative instance integration
  intent interface internal inventory ip item job journal json key kv language last latency
  latest layer layout lead leaderboard league ledger lesson level library license limit line
  listing local locale location machine mailbox main map master me media medium meeting member
  membership menu meta metadata method metric migration milestone minute mode model module month
  monthly my name namespace nearby network news node notification number object office offset
  openapi operator option org organisation organization origin outage output overview owner
  package parameter part participant partner party path payment payout peer people performance
  period permalink permission person phone photo pipeline plan platform player playlist plugin
  pod point policy pool popular port portfolio position preference presence price pricing
  priority product profile program project promotion property proposal protection protocol
  provider proxy quarter question quiz quota r2 range rating raw reaction readme reason receipt
  recent recipe recipient reference region registry relation remote repo repository reservation
  resource response result revision role room root round router row rss rule sale schema scope
  script season secret section segment self seller sender server service session setting shard
  sheet shift shipment shop sidebar signature site size sla slot snippet social source space
  spec ssh ssl stage standard standing stat state statement station statistic status step stock
  storage story string subject subnet subscriber subscription summary supplier support survey
  symbol system tab table target task tax team template tenant term theme thread ticket tier
  tile time timeline timesheet timezone tls today token tool top topic total traffic transaction
  translation tree trend tunnel type unit unread upcoming uptime url usage user value variable
  variant vendor version video visit visitor vm volume voucher wallet warehouse weather web
  website week weekly whoami widget wiki window word worker workflow workspace xml yaml year
  zone`.split(/\s+/),
);
/** Things only when many: alone each is an order too, as in `/numbers/7/release`. */
const MANY = new Set(
  `alert audit backup batch bill block book build charge check checkout commit contact credit cycle
  default deploy discount dispute download email exchange export feed file filter flag forward
  hook host import install invite invoice issue label link live load lock log login mail market
  match mention merge message monitor note offer open order page ping place plan poll post
  primary private process public pull purchase push query queue quote rate record redirect
  refund release reply request review reward route run sample scan schedule score search share
  snapshot start store stream tag test text track trade transfer trip update view watch webhook`.split(
    /\s+/,
  ),
);
/** Collections whose things have two names: `/repos/owner/name`. */
const TWICE = /^(?:repos|repositories)$/;
/** The verbs that look: `users.list`, `getUser`. */
const LOOKS = /^(?:list|get|info|search|history|find|show|read|view|lookup|count|by|of)$/;
/** An ending that says how to write the answer, and nothing of what is asked. */
const FORMAT = /\.(?:json|xml|csv|txt|ya?ml|rss|atom|html)$/i;
/** Parts of a repository followed by folders and files, which may have any name. */
const FILES = /^(?:contents|src|compare|git\/(?:refs?|trees|blobs|commits|tags))(?:\/|$)/;
/** Those followed by one name of their own. */
const BRANCHES = /^(?:commits|branches|tags|releases)\/[^/]+$/;
/** Names of two words whose first alone would be an order. */
const PAIRS =
  /(?<![a-z])(?:(?:pull|merge)[-_]?(?=requests)|(?:order|invoice|line)[-_]?(?=items)|rate[-_]?(?=limit)|issue[-_]?(?=comments)|message[-_]?(?=templates)|primary[-_]?(?=ips)|load[-_]?(?=balancers)|checkout\/(?=sessions))/gi;
/** Names of a query that only sound like an order. */
const BEGINS = /^start(?:ing[ _-]after|[ _-](?:date|time|cursor|index))?$/;
/** Nobody looks at things with so long a question. */
const MAX_QUERY = 8_000;
/** A name that is an order whatever its value: `?action=x`. */
const ORDERS =
  /^(?:actions?|act|cmd|command|op|operation|do|func|function|call|verb|exec|execute|run|proc|procedure|trigger|mutation|method)$/;
/** What may be just on or off: how to look, which to show, how many. Of any other, `?rotate=1` is an order. */
const SWITCHES =
  /^(?:(?:include|with|without|show|only|is|has|hide|exclude|no|not|max|min|per|page|sort|filter|count|expand|starting|ending)(?![a-z]).*|(?:order|group|return|use)(?:[ _-](?:by|fields?|type|format|dir|direction|total|counts?|cache|ids?))?|.*(?<![a-z])(?:id|ids|page|size|limit|count|offset|number|version|level|depth|only)|all|active|inactive|archived|asc|deleted|removed|desc|descending|details?|draft|embed|enabled|disabled|favou?rite|first|last|from|to|full|hidden|limit|mine|n|open|closed|completed|paginate|pretty|private|public|published|raw|recursive|reverse|skip|start|strict|summary|take|total|unread|unique|v|verbose|visible|after|before|since|day|month|year|week|quantity|rows|top|step|interval|days|hours)$/;
const ON = /^(?:|[01]|true|false|yes|no|on|off|[ynt])$/;
/** Where a text to look for goes, which may say anything but an order to a database. */
const SEARCHED = /^(?:q|query|search|term|terms|text|keywords?|phrase)$/;
/** How an order in any language of queries starts, after its signs and brackets. */
const STATEMENT =
  /^[^a-z0-9]*(?:insert|upsert|update|alter|create|drop|replace|merge|grant|exec(?:ute)?|call|set|with|begin|do|declare|match|optional|unwind|foreach|rename|copy|load|attach|detach|vacuum|reindex|handler|pragma|explain|analyze|lock|kill|let|define|put|refresh|cluster|comment|export|import|into|outfile)\s/;
/** Words that change something, which only a text with the signs of a language says as an order. */
const CLAUSE =
  /(?<![a-z])(?:set|create|merge|insert|upsert|update|copy|rename|load|call|foreach|into|outfile|dumpfile|store|put|add|write|replace|alter|grant|detach)(?![a-z])/;
const SIGNS = /[({=|]/;
/** A function may do anything: `select setval(…)`. */
const CALLS = /(?<![a-z])select(?![a-z])[\s\S]*\(/;
const ORDER =
  /^\s*(?:insert|update|alter|create|drop|replace|merge|grant|exec(?:ute)?|call|set|with|begin|do)\s|[<;]|\/\*|--|(?<![a-z])(?:update\s[\s\S]*\sset|insert\s+into|select\s[\s\S]*\sinto|delete\s+from|set\s+password)(?![a-z])|(?<![a-z])mutation(?![a-z])[\s\S]*\{/;

const ordersData = (text: string) =>
  ORDER.test(text) ||
  STATEMENT.test(text) ||
  CALLS.test(text) ||
  (SIGNS.test(text) && CLAUSE.test(text));

const wordy = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
/** A text both as its capitals part it and with none: a server may not care about `/dElete`. */
const ways = (text: string) => [wordy(text), text.toLowerCase()];

/** A text as a service may come to read it: its percents and escapes undone, as often as there are. */
function decoded(text: string): string {
  const char = (_: string, hex?: string, ten?: string) =>
    String.fromCharCode(hex ? Number.parseInt(hex, 16) : Number(ten));
  let now = text;
  for (let times = 0; times < 5; times++) {
    const next = now.replace(
      /(?:%(?:u00)?|\\u00|\\x|\\u\{0*|&#x0*)([0-7][0-9a-f])(?:\}|;)?|&#0*(\d{2,3});?/gi,
      char,
    );
    if (next === now) return now;
    now = next;
  }
  // Nobody writes an honest text so deep: it is taken for what it hides.
  return `${now} delete`;
}

/** A comment and a tag of a page, each up to the next sign: so a text is gone over once. */
const COMMENT = /<!--[^<>]*-->/g;
const TAG = /<[a-z/][^<>]*>/gi;

/** What always asks, whatever the person let go: what reads as an erasure, in any part of a call. */
export function erases(call: ServiceCallAsked): boolean {
  if (call.method === "DELETE") return true;
  const query = Object.entries(call.query ?? {}).flat();
  const { body = "" } = call;
  const sent = typeof body === "string" ? body : JSON.stringify(body);
  const text = decoded([call.path, ...query, sent].join(" "));
  if (ways(text).some((way) => ERASES.test(way))) return true;
  // What reads a page drops its marks, and a word split by them is whole again.
  const bare = text.replace(COMMENT, "");
  const said = bare.replace(TAG, "");
  // A page with more than plain tags and comments may be read as any other.
  if (/<[!?]/.test(bare) || (said !== bare && /[<>]/.test(said))) return true;
  return ways(said).some((way) => ERASES.test(way));
}

/** Whether a text has an order to erase, and not what was erased. */
const saysErase = (text: string) => ways(text).some((way) => ERASES.test(way.replace(ERASED, " ")));
const says = (text: string) =>
  saysErase(text) ||
  ways(text).some((way) => ACTS.test(way)) ||
  namesWrite(text) ||
  namesWrite(text.toLowerCase());

/** Where a path starts, which says nothing of what comes next: `/api/v4`, `/2.0`. */
const ROOT = /^(?:api|rest|admin|client|v?\d+(?:[.-]\d+)*)$/i;
/** One thing among many by its look: a number, a code, an address. */
function isId(segment: string): boolean {
  if (/^\d[\dTZ.:_+-]*$|^[^\s:@]+@[\w-]+(?:\.[\w-]+)+$/.test(segment)) return true;
  if (!/\d/.test(segment) || !/^[\w-]+$/.test(segment)) return false;
  if (/^[0-9a-f-]{7,}$/i.test(segment)) return true;
  // `cus_9sK2…`: letters that stand together may be an order, as in `defrost7`, and ask.
  const code = segment.replace(/^[a-z]{1,3}[_-]/i, "");
  const long = code.length >= 16 && code.replace(/\D/g, "").length >= 3;
  const most = long ? 4 : code.length >= 10 ? 3 : 2;
  return (code.match(/[a-z]+|[A-Z]+/g) ?? []).every((run) => run.length <= most);
}

/** What a word may be one of: `releases` of `release`, `boxes` of `box`. Empty when it is no plural. */
const singles = (word: string) =>
  word === "children"
    ? ["child"]
    : [
        ...(/(?<!s)s$/.test(word) ? [word.slice(0, -1)] : []),
        ...(/(?:[sxz]|ch|sh)es$/.test(word) ? [word.slice(0, -2)] : []),
        ...(/ies$/.test(word) ? [`${word.slice(0, -3)}y`] : []),
      ];

const isKnown = (word: string) =>
  THINGS.has(word) ||
  LOOKS.test(word) ||
  singles(word).some((one) => THINGS.has(one) || MANY.has(one));
/** More words of a question, which say how to look. */
const HOWS =
  /^(?:\d+|a|after|all|and|any|as|asc|at|before|created|cursor|desc|direction|distinct|embed|end|ending|eq|exclude|expand|expands|extend|fields|from|gt|gte|ids|in|include|is|lang|like|limit|locale|lt|lte|max|min|ne|next|not|on|only|or|order|page|per|pretty|prev|previous|published|q|ref|select|sha|since|size|slug|sort|starting|sub|to|until|updated|with|without)$/;

/** What a segment names: `dns_records` is many, `userProfile` is one. Each of its words is known. */
function named(segment: string): "many" | "one" | undefined {
  const words = wordy(segment.replace(FORMAT, ""))
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const known = (word: string, at: number) =>
    isKnown(word) ||
    // After a word that looks, one alone is what it looks at: `lookupByEmail`.
    (MANY.has(word) && LOOKS.test(words[at - 1] ?? ""));
  if (!words.length || !words.every(known)) return undefined;
  const end = words.at(-1) ?? "";
  return singles(end).length ? "many" : "one";
}

/**
 * Whether a path goes from things to things: `/v1/zones/7/records`, `/repos/ana/site/issues`. It
 * may not end in a word nobody knows, even where a name may stand: `/servers/defrost` is no read.
 */
function namesThings(path: string): boolean {
  const all = path.split("/").filter(Boolean);
  const start = all.findIndex((segment) => !ROOT.test(segment));
  let names = 0;
  let twice = false;
  for (const [at, segment] of (start < 0 ? [] : all.slice(start)).entries()) {
    const what = named(segment);
    const isLast = start + at === all.length - 1;
    if (names > 0 && (isId(segment) || !isLast || (twice && names === 1))) {
      // A word that names things begins anew, but where a name must stand.
      names--;
      if (!what || twice) continue;
    } else if (!what) return false;
    const rest = all.slice(start + at).join("/");
    if (twice && (FILES.test(rest) || BRANCHES.test(rest))) return true;
    twice = TWICE.test(segment.toLowerCase());
    names = twice ? 2 : 1;
    if (what === "one" && !isId(all[start + at + 1] ?? "")) names = 0;
  }
  return true;
}

/** Only a GET or HEAD that plainly looks at things is a read. */
export function readsOnly(call: ServiceCallAsked): boolean {
  if ((call.method !== "GET" && call.method !== "HEAD") || call.body !== undefined) return false;
  // Some only sound like an order.
  const path = decoded(call.path)
    .replace(PAIRS, "")
    .replace(/(\/tokens?)\/verify$/i, "$1");
  const query = Object.entries(call.query ?? {});
  if (query.length > 50 || query.flat().join("").length > MAX_QUERY) return false;
  if (says(path) || !namesThings(path)) return false;
  return query.every(([rawName, rawValue]) => {
    const value = decoded(rawValue);
    // As a service may read a name: ` action`, `action[]` and `a[action]` are `action`.
    const parts = decoded(rawName)
      .split(/[^A-Za-z0-9_-]+|^_+|_+$/)
      .filter(Boolean);
    const name = parts.join("_");
    const low = wordy(name);
    if ([name, ...parts].some((one) => ORDERS.test(wordy(one)) || ORDERS.test(one.toLowerCase())))
      return false;
    const words = low.split(/[^a-z0-9]+/).filter(Boolean);
    const plain = words.every((word) => isKnown(word) || MANY.has(word) || HOWS.test(word));
    // A name nobody knows may be an order, whatever its value.
    if (!plain && !SWITCHES.test(low) && !SEARCHED.test(low)) return false;
    // `start=10` is where to begin; `rotate=1` is what to do.
    if (BEGINS.test(low) ? saysErase(name) : says(name)) return false;
    if (ON.test(value.trim().toLowerCase()) && !SWITCHES.test(low)) return false;
    return SEARCHED.test(low)
      ? !ordersData(value.toLowerCase()) && !saysErase(value)
      : !says(value);
  });
}
