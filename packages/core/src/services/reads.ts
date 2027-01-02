import type { ServiceCallAsked } from "@devpit/protocol";
import { namesWrite } from "../mcp/connections.ts";

/*
 * Which calls go without a click. No list holds every word of a write, so the shape decides: a GET
 * is free only when its path plainly names things to look at, and each part of its query says how
 * to look at them. What is not plain asks. The words below only take away from that.
 */

/** What reads as an erasure or as several calls in one. */
const ERASES =
  /delete|remove|destroy|purge|erase|wipe|truncate|terminate|revoke|flush|rebuild|trash|prune|(?<![a-z])(?:(?:clear|empty|del|unlink|reset)(?![a-z])|drop(?!down|box|lets?(?![a-z])|ped(?![a-z]))|batch|bulk)/;
/** What was erased is only looked at, in a read: `include_deleted`, `deletedAt`, `status=terminated`. */
const ERASED =
  /(?<![a-z])(?:include|with|show|only|is|has|hide|exclude|not)?(?:deleted|deletions?|removed|removals?|destroyed|purged|erased|wiped|truncated|terminated|revoked|trashed|pruned|flushed|rebuilt|batches)(?:at|by|on|since|before|after|until)?(?![a-z])/g;
/** More words of a write, and those that start a name run together: `/reboot`, `/createuser`. */
const ACTS =
  /(?<![a-z])(?:reboot|shutdown|restart|refund|suspend|send|create|update|insert|publish|cancel|approve|transfer|enable|disable|toggle|reset|start|stop|flush|rotate|trigger|execute|invoke|activate|deactivate|register|subscribe|unsubscribe|import|install|uninstall|upload|assign|archive|restore|rollback|renew|regenerate|ban|kick|block|unblock|lock|unlock)(?!(?:s|e?rs?|(?:le|re|e)?d(?:at|by|on|since|before|after|until)?|l?ations?)(?![a-z]))/;
/** Things, alone or many. Any other word may be an order, and asks. */
const THINGS = new Set(
  `access account action activity address admin alarm alert alias analytics app application area
  article artifact asset audit auth availability badge balance bank bill billing blob board body
  book booking box branch brand bucket budget business calendar campaign card cart case cashflow
  catalog category cell certificate channel chart checkout child city class client cloud cluster
  code collection column comment commit company compare component condition config configuration
  connection contact container content context contract conversation cookie cost country coupon
  course credential credit cron currency current custom customer cycle d1 daily dashboard data
  database dataset date day default deal delivery department deployment destination detail device
  diff digest dimension directory discount dispute dns document domain droplet early email employee
  endpoint entity entry environment error event exchange expense experiment external feature fee
  feed field file filter firewall firmware flag floating folder follower font forecast form forward
  function game gateway general geo git global goal graph group guest guide head header health
  healthz heartbeat help history holiday home host hour hourly icon identity image inbox incident
  index info initiative instance integration intent interface internal inventory invite invoice ip
  issue item job journal json key kv label language last latency latest layer layout lead league
  leaderboard ledger lesson level library license limit line link listing live load local locale
  location log login machine mail mailbox main map market master match me media medium meeting
  member membership menu merge message meta metadata method metric migration milestone minute mode
  model module monitor month monthly my name namespace nearby network news node note notification
  number object offer office offset open openapi operator option order org organisation
  organization origin outage output overview owner package page parameter part participant partner
  party path payment payout peer people performance period permission person phone photo ping pipeline
  place plan platform player playlist plugin pod point policy poll pool popular port portfolio
  position preference presence price pricing primary priority private process product profile
  program project promotion property proposal protocol provider proxy public pull purchase quarter
  query question queue quiz quota quote r2 range rate rating raw reaction readme reason receipt
  recent recipe recipient record redirect reference region registry relation remote reply repo
  repository request reservation resource response result review revision reward role room root
  round route router row rss rule sale sample scan schema scope score script season section secret
  segment self seller sender server service session setting shard share sheet shift shipment shop
  sidebar signature site size sla slot snippet social source space spec ssl stage standard
  standing state statement station stat statistic status step stock storage store story stream
  string subject subnet subscriber subscription summary supplier support survey symbol system
  tab table tag target task tax team template tenant term text theme thread ticket tier tile
  time timeline timesheet timezone tls today token tool top topic total track trade traffic trend
  transaction translation tree trend trip tunnel type unit unread upcoming uptime url usage user
  value variable variant vendor version video visit visitor vm volume voucher wallet warehouse
  weather web website week weekly whoami widget wiki window word worker workflow workspace xml
  yaml year zone`.split(/\s+/),
);
/** Things only when many: alone each is an order too, as in `/numbers/7/release`. */
const MANY = new Set(
  `backup batch block build charge check deploy download email export hook import install lock mention
  plan post push refund release run schedule search snapshot start test transfer update view
  watch webhook`.split(/\s+/),
);
/** Collections whose things have two names: `/repos/owner/name`. */
const TWICE = /^(?:repos|repositories)$/;
/** The verbs that look: `users.list`, `getUser`. */
const LOOKS =
  /^(?:list|get|info|search|history|find|show|read|view|lookup|count|all|by|of|for|and)$/;
/** An ending that says how to write the answer, and nothing of what is asked. */
const FORMAT = /\.(?:json|xml|csv|txt|ya?ml|rss|atom|html)$/i;
/** Parts of a repository, whose own names follow: branches, folders and files. */
const INSIDE = /^(?:contents|commits|branches|git|compare|readme|tags|releases|src)$/;
/** A name that is an order whatever its value: `?action=x`. */
const ORDERS =
  /^(?:actions?|act|cmd|command|op|operation|do|func|function|call|verb|exec|execute|run|proc|procedure|trigger|mutation|method)$/;
/** What may be just on or off: how to look, which to show, how many. Of any other, `?rotate=1` is an order. */
const SWITCHES =
  /^(?:(?:include|with|without|show|only|is|has|hide|exclude|no|not|max|min|per|page|sort|order|filter|group|count|expand|return|use|starting|ending)(?![a-z]).*|.*(?<![a-z])(?:id|ids|page|size|limit|count|offset|number|version|level|depth|only)|all|active|inactive|archived|asc|deleted|removed|desc|descending|details?|draft|embed|enabled|disabled|favou?rite|first|last|from|to|full|hidden|limit|mine|n|open|closed|paginate|pretty|private|public|published|raw|recursive|reverse|skip|start|strict|summary|take|total|unread|unique|v|verbose|visible|after|before|since|day|month|year|week|quantity|rows|top|step|interval|days|hours)$/;
const ON = /^(?:|[01]|true|false|yes|no|on|off|[ynt])$/;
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
const ROOT = /^(?:api|rest|admin|client|v?\d+(?:[.-]\d+)*)$/i;
/** One thing among many by its look: a number, a code, an address. */
const isId = (segment: string) =>
  /\d|@/.test(segment) ||
  segment.length >= 24 ||
  /^[a-z]{2,6}_(?=.*[A-Z])[A-Za-z]{8,}$/.test(segment);

const one = (word: string) =>
  word === "children"
    ? "child"
    : word.replace(/ies$/, "y").replace(/(?<=[sxz]|ch|sh)es$|(?<!s)s$/, "");

/** What a segment names: `dns_records` is many, `userProfile` is one. Each of its words is known. */
function named(segment: string): "many" | "one" | undefined {
  // Of `chat.getPermalink` only what comes last is done.
  const last = segment.replace(FORMAT, "").split(".").pop() ?? "";
  const words = wordy(last)
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const end = words.at(-1) ?? "";
  // A name that starts by looking looks, whatever it is at.
  if (words.length > 1 && /^(?:get|list|lookup|find|show|search)$/.test(words[0] ?? ""))
    return "one";
  if (
    !words.length ||
    !words.every(
      (word) =>
        THINGS.has(word) ||
        THINGS.has(one(word)) ||
        LOOKS.test(word) ||
        (word !== one(word) && MANY.has(one(word))),
    )
  )
    return undefined;
  return end !== one(end) ? "many" : "one";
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
    if (twice && INSIDE.test(segment)) return true;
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
  const query = Object.entries(call.query ?? {});
  return (
    query.length <= 50 &&
    query.every(([rawName, rawValue]) => {
      const [name, value] = [decoded(rawName), decoded(rawValue)];
      const low = wordy(name);
      if (ORDERS.test(low) || ORDERS.test(name.toLowerCase())) return false;
      // `start=10` is where to begin; `rotate=1` is what to do.
      if (SWITCHES.test(low) ? saysErase(name) : says(name)) return false;
      if (ON.test(value.trim().toLowerCase()) && !SWITCHES.test(low)) return false;
      return SEARCHED.test(low)
        ? !ORDER.test(value.toLowerCase()) && !saysErase(value)
        : !says(value);
    })
  );
}
