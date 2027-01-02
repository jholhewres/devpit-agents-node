import type { ServiceCallAsked } from "@devpit/protocol";
import { namesWrite } from "../mcp/connections.ts";

/*
 * Which calls go without a click. No list holds every word of a write, so the shape decides: a GET
 * is free only when its path plainly names things to look at, and each part of its query says how
 * to look at them. What is not plain asks. The words below only take away from that.
 */

/** What reads as an erasure or as several calls in one. */
const ERASES =
  /delete|remove|destroy|purge|erase|wipe|truncate|terminate|revoke|(?<![a-z])(?:drop(?!down|box|lets?(?![a-z])|ped(?![a-z]))|batch|bulk)/;
/** What was erased is only looked at, in a read: `include_deleted`, `deletedAt`, `status=terminated`. */
const ERASED =
  /(?<![a-z])(?:include|with|show|only|is|has|hide|exclude|not)?(?:deleted|deletions?|removed|removals?|destroyed|purged|erased|wiped|truncated|terminated|revoked|batches)(?:at|by|on|since|before|after|until)?(?![a-z])/g;
/** More words of a write, and those that start a name run together: `/reboot`, `/createuser`. */
const ACTS =
  /(?<![a-z])(?:reboot|shutdown|restart|refund|suspend|send|create|update|insert|publish|cancel|approve|transfer|enable|disable|toggle|reset|start|stop|flush|rotate|trigger|execute|invoke|activate|deactivate|register|subscribe|unsubscribe|import|install|uninstall|upload|assign|archive|restore|rollback|renew|regenerate|ban|kick|block|unblock|lock|unlock)(?!(?:s|e?rs?|(?:le|re|e)?d(?:at|by|on|since|before|after|until)?|l?ations?)(?![a-z]))/;
/** Words that only look at things, or name one of them. Ending in `s`, a word is taken for many. */
const PLAIN = new Set(
  `account activity address alert all analytics api app application article audit auth availability
  balance billing branch brand bucket budget build calendar campaign card cart catalog category
  certificate channel chart chat city client cloud cluster collection comment commit company
  config configuration contact content context country coupon credit current customer dashboard data
  database dataset date default deployment detail device diff directory dns document domain draft
  email endpoint entity entry environment event example exchange expense export feed field file
  folder forecast form game gateway geo global graph group health healthz heartbeat help history
  home host identity image inbox index info instance instances integration inventory invoice item
  job json key language latest latency layout lead ledger license limit link list live location log
  login map market me media member membership message meta metadata metric model month my network
  news node note notification number object offer open openapi order org organisation organization
  overview owner package page payment permission person ping plan player pod poll popular portfolio
  post price pricing private product profile project provider proxy public quota quote random range
  rate rating readme record recent record region registry release repo report repository request
  resource response rest result review revision role room route rss rule sale schedule schema score
  search self seller server service session setting shipment shop site size sla snapshot source
  space spec state stat statistic status stock storage store story stream subscription suggest
  summary supplier support system table tag task team template tenant test thread ticket time
  timeline timezone today token top topic total trace traffic trend type unread upcoming uptime
  usage user value vendor version video view volume wallet weather webhook week whoami widget wiki
  workflow workspace xml yaml year zone`.split(/\s+/),
);
/** Collections whose things have two names: `/repos/owner/name`. */
const TWICE = /^(?:repos|repositories)$/;
/** The verbs of a name such as `users.list`, or an ending that says how to write the answer. */
const LOOKS =
  /^(?:list|get|info|search|history|find|show|read|view|lookup|count|json|xml|csv|txt|yaml|rss|atom|html)$/;
/** A name that is an order whatever its value: `?action=x`. */
const ORDERS =
  /^(?:actions?|act|cmd|command|op|operation|do|func|function|call|verb|exec|execute|run|proc|procedure|trigger|mutation|method)$/;
/** What may be just on: how to look, which to show, how many. Of any other, `?rotate=1` is an order. */
const SWITCHES =
  /^(?:(?:include|with|without|show|only|is|has|hide|exclude|no|not|max|min|per|page|sort|order|filter|group|count|expand|return|use)(?![a-z]).*|.*(?<![a-z])(?:id|ids|page|size|limit|count|offset|number|version|level|depth|only)|all|active|inactive|archived|asc|deleted|removed|desc|descending|details?|draft|embed|enabled|disabled|favou?rite|first|last|from|to|full|hidden|limit|mine|n|open|closed|paginate|pretty|private|public|published|raw|recursive|reverse|skip|start|strict|summary|take|total|unread|unique|v|verbose|visible|after|before|since|day|month|year|week|quantity|rows|top|step|interval|days|hours)$/;
const ON = /^(?:|1|true|yes|on|y|t)$/;
/** Where a text to look for goes, which may say anything but an order to a database. */
const SEARCHED = /^(?:q|query|search|term|terms|text|keywords?|phrase)$/;
const ORDER =
  /^\s*(?:insert|update|alter|create|drop|replace|merge|grant|exec(?:ute)?|call|set|with|begin|do)\s|[<;]|\/\*|--|(?<![a-z])(?:update\s[\s\S]*\sset|insert\s+into|select\s[\s\S]*\sinto|delete\s+from|set\s+password)(?![a-z])|(?<![a-z])mutation(?![a-z])[\s\S]*\{/;

const wordy = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
/** A text both as its capitals part it and with none: a server may not care about `/dElete`. */
const ways = (text: string) => [wordy(text), text.toLowerCase()];

/** A text as a service may come to read it: its percents and escapes undone, as often as there are. */
function decoded(text: string): string {
  const char = (_: string, percent?: string, code?: string) =>
    String.fromCharCode(Number.parseInt(percent ?? code ?? "", 16));
  let now = text;
  for (let times = 0; times < 5; times++) {
    const next = now.replace(/%([0-7][0-9a-f])|\\u(00[0-7][0-9a-f])/gi, char);
    if (next === now) return now;
    now = next;
  }
  // Nobody writes an honest text so deep: it is taken for what it hides.
  return `${now} delete`;
}

/** What always asks, whatever the person let go: what reads as an erasure, in any part of a call. */
export function erases(call: ServiceCallAsked): boolean {
  if (call.method === "DELETE") return true;
  const query = Object.entries(call.query ?? {}).flat();
  const { body = "" } = call;
  const sent = typeof body === "string" ? body : JSON.stringify(body);
  return ways(decoded([call.path, ...query, sent].join(" "))).some((text) => ERASES.test(text));
}

/** Whether a text has an order to erase, and not what was erased. */
const saysErase = (text: string) => ways(text).some((way) => ERASES.test(way.replace(ERASED, " ")));
const says = (text: string) =>
  saysErase(text) ||
  ways(text).some((way) => ACTS.test(way)) ||
  namesWrite(text) ||
  namesWrite(text.toLowerCase());

/** Where a path starts, which says nothing of what comes next: `/api/v4`, `/2.0`. */
const ROOT = /^(?:api|rest|v?\d+(?:\.\d+)*)$/i;
/** One thing among many by its look: a number, a code, an address. */
const isId = (segment: string) => /\d|@/.test(segment) || segment.length >= 24;

/** What a word of a path names, by its last part: `dns_records` is many, `userProfile` is one. */
function named(segment: string): "many" | "one" | undefined {
  const dot = segment.lastIndexOf(".");
  // `users.list`, `zones.json`: its ending says whether it looks, whatever stands before.
  if (dot > 0 && /^[a-z]+$/i.test(segment.slice(dot + 1)))
    return LOOKS.test(segment.slice(dot + 1).toLowerCase()) ? "one" : undefined;
  const last =
    wordy(segment)
      .split(/[^a-z0-9]+/)
      .findLast(Boolean) ?? "";
  if (/^[a-z]{3,}(?<!s)s$/.test(last)) return "many";
  return PLAIN.has(last) || LOOKS.test(last) ? "one" : undefined;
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
    twice = TWICE.test(segment.toLowerCase());
    names = twice ? 2 : 1;
    if (what === "one" && !isId(all[start + at + 1] ?? "")) names = 0;
  }
  return true;
}

/** Only a GET or HEAD that plainly looks at things is a read. */
export function readsOnly(call: ServiceCallAsked): boolean {
  if ((call.method !== "GET" && call.method !== "HEAD") || call.body !== undefined) return false;
  // Two that only sound like an order.
  const path = decoded(call.path)
    .replace(/merge([-_]?)requests/gi, "pull$1requests")
    .replace(/(\/tokens?)\/verify$/i, "$1");
  if (says(path) || !namesThings(path)) return false;
  return Object.entries(call.query ?? {}).every(([rawName, rawValue]) => {
    const [name, value] = [decoded(rawName), decoded(rawValue)];
    const low = wordy(name);
    if (ORDERS.test(low) || ORDERS.test(name.toLowerCase())) return false;
    // `start=10` is where to begin; `rotate=1` is what to do.
    if (low !== "start" && says(name)) return false;
    if (ON.test(value.trim().toLowerCase()) && !SWITCHES.test(low)) return false;
    return SEARCHED.test(low)
      ? !ORDER.test(value.toLowerCase()) && !saysErase(value)
      : !says(value);
  });
}
