import { anyCase } from "./hide-values.ts";
import { partsOf } from "./secret-parts.ts";

/** A part of a text: where it starts and where it ends. */
type Span = [from: number, to: number];

/** What stands for a secret in text that leaves the computer. */
export const HIDDEN = "[hidden]";

/**
 * Hides the secrets of a text that only says something, as a label. What the
 * operator decides on is told `whole`, or not at all: undefined when any of it
 * may be a secret, for what was hidden could be what runs.
 */
export interface Mask {
  (text: string): string;
  /** `code`: the text is of a program's file, where a word without quotes is a name. */
  (text: string, as: "whole", code?: boolean): string | undefined;
}

/** Keys and tokens told by their own look, wherever they are. */
const KNOWN = new RegExp(
  [
    // Anthropic, OpenAI, Stripe and the many that took after them.
    "\\b(?:sk|pk|rk|whsec)[-_][A-Za-z0-9_-]{16,}",
    "\\bgh[pousr]_[A-Za-z0-9]{20,}",
    "\\bgithub_pat_[A-Za-z0-9_]{20,}",
    "\\bglpat-[A-Za-z0-9_-]{16,}",
    "\\bxox[a-z]-[A-Za-z0-9-]{10,}",
    "\\bnpm_[A-Za-z0-9]{30,}",
    "\\b(?:AKIA|ASIA)[A-Z0-9]{16}\\b",
    "\\bAIza[A-Za-z0-9_-]{30,}",
    "\\bya29\\.[A-Za-z0-9_-]{20,}",
    "\\bATATT[A-Za-z0-9_=-]{20,}",
    "\\bSG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}",
    "\\b[0-9]{8,10}:AA[A-Za-z0-9_-]{30,}",
    "\\beyJ[A-Za-z0-9_-]{8,1000}\\.[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]*)?",
    // One line of a key's body, when its first line is not there to tell.
    "(?<=^[-+ ])[A-Za-z0-9+/]{60,}={0,2}$|^[A-Za-z0-9/][A-Za-z0-9+/]{59,}={0,2}$",
    // Long and random: letters of both cases and digits, no path and no plain word.
    "(?:(?<=\\\\[nrt])|(?<![\\w/.\\\\-]))(?=[A-Za-z0-9_-]{0,200}[a-z])(?=[A-Za-z0-9_-]{0,200}[A-Z])(?=(?:[A-Za-z_-]{0,200}[0-9]){4})[A-Za-z0-9_-]{40,}(?![\\w/.-])",
  ].join("|"),
  "gm",
);

/** What a private key's lines come after, and one of them: in a file, in a diff or written out in a JSON. */
const KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g;
const KEY_LINE = /(?:\r?\n|\\r|\\n){1,4}[-+ ]?([A-Za-z0-9+/=]{1,76})(?![A-Za-z0-9+/=])/y;
const KEY_END = /(?:\r?\n|\\r|\\n){1,4}[-+ ]?-----END /y;

/**
 * The part of a name that says its value is a secret, up to the name's end:
 * `DB_PASSWORD`, `apiKey`, `x-auth-token`. Not of one that says what kind of
 * thing it is, where it is or how many there are: `TOKEN_FILE`, `tokens_per_day`.
 * In Portuguese too: `senha`, `chave de API`; not in `desenha` or `resenha`.
 */
const PORTUGUESE =
  "(?:(?<!de|re)senha|segredo|credencia(?:l|is)|chaves?[-_ ]?(?:d[aeo]s?[-_ ]?)?(?:api|acesso|secreta|privada))";
const NAME =
  "(?:password|passwd|passphrase|(?<![A-Za-z])(?:(?:ssh|db|pg|my|ftp|smtp|mail|user|admin|root|redis|rsync|svn)?pass(?!w|phrase|o|ed|age|ing|iv)|pwd)|secret|token|credential|cookie|(?:api|access|private|auth|signing|encryption)[-_]?key|" +
  PORTUGUESE +
  ")" +
  "(?!i[sz]|s?[-_]?(?:per|type|count|limit|url|uri|file|path|name|expir|ttl|max|min|id|field|len|policy|tipo|limite|arquivo|caminho|nome|tamanho|validade)(?![a-z]{3}))[A-Za-z0-9_]{0,32}";
/** A quote, also as it is written inside another one. */
const QUOTE = "\\\\{0,3}[\"']";
/** Between words of one line; a line that ends in `\` goes on in the next. */
const GAP = "(?:[ \\t]|\\\\\\r?\\n){1,20}";
/** After a flag, which may be in quotes, or one of a list of words. */
const THEN = `(?:${QUOTE})?(?:${GAP}|[ \\t]{0,20},\\s{0,40})`;
/** A short flag of the programs that are named, its value right after it or apart. */
const short = (programs: string, flag: string) =>
  `\\b(?:${programs})\\b[^;&|\\n]{0,200}?[ \\t]["']?-${flag}(?:${THEN}|=|(?=["']?[^\\s"',=]))`;
/** A short flag whose value is always apart. */
const apart = (programs: string, flag: string) =>
  `\\b(?:${programs})\\b[^;&|\\n]{0,200}?[ \\t]["']?-${flag}${THEN}`;
/** What comes right before a secret, whose own text is read by `valueAt`. */
const BEFORE_VALUE = [
  // A name and its value, in a shell, a JSON, an env or a settings file.
  new RegExp(
    `${NAME}(?:${QUOTE})?(?:[ \\t]{0,20}:[ \\t]{0,20}|[ \\t]{0,20}=(?!={1,2}[ \\t])(?:\\\\\\r?\\n)?[ \\t]{0,20})`,
    "gi",
  ),
  // A flag and its value.
  new RegExp(`(?<=(?:^|[\\s"'])--?[A-Za-z0-9-]{0,40})${NAME}${THEN}(?!-)`, "gim"),
  // What a name in a program is given, compared with or has for want of a value: `x ?? "y"`.
  new RegExp(
    `${NAME}(?:${QUOTE})?[\\])}]{0,3}[ \\t]{0,20}(?:=>|\\|\\||\\?\\?|\\bor\\b|[?!]?:[ \\t]{0,4}[\\w.<>|[\\] ]{1,60}=)[ \\t]{0,20}(?=${QUOTE})`,
    "gi",
  ),
  new RegExp(
    `(?!(?<![\\w$-])tokens?\\b)${NAME}(?:${QUOTE})?[\\])}]{0,3}[ \\t]{0,20}(?:[=!]==?|=~|-eq|-ne)[ \\t]{0,20}(?=${QUOTE})`,
    "gi",
  ),
  // `getenv("DB_PASSWORD", "x")`: a list of names is none.
  new RegExp(
    `\\b\\w{0,30}(?:env|environ|get|fetch|config|default)\\w{0,20}\\([ \\t]{0,20}${QUOTE}\\w{0,60}?${NAME}${QUOTE}[ \\t]{0,20},[ \\t]{0,20}(?=${QUOTE})`,
    "gi",
  ),
  // `PASSWORD 'x'` in SQL, `#define`, a `.netrc`, and a tag.
  new RegExp(`${NAME}[ \\t]{1,20}(?=["'])`, "gi"),
  new RegExp(`#[ \\t]{0,20}define[ \\t]{1,20}\\w{0,60}?${NAME}[ \\t]{1,20}`, "gi"),
  /\blogin\s{1,20}\S{1,200}\s{1,20}password\s{1,20}/gi,
  new RegExp(`<[\\w:.-]{0,40}?${NAME}(?:[ \\t][^<>\\n]{0,200})?>(?=[^<>\\n]{1,400}<\\/)`, "gi"),
  // Those of a few programs whose flags say nothing by their name.
  new RegExp(
    [
      short("sshpass", "p"),
      apart(
        "(?:docker|podman|nerdctl|buildah|skopeo|oc|az|helm[ \\t]{1,20}registry)[ \\t]{1,20}login",
        "p",
      ),
      `\\blogin\\b[^;&|\\n]{0,200}?[ \\t]-p=`,
      "\\b(?:mysql(?:dump|admin)?|mariadb(?:-dump|-admin)?|7z[ar]?)\\b[^;&|\\n]{0,200}?[ \\t][\"']?-p(?=[\"']?[^\\s\"'])",
      apart("redis-cli", "a"),
      apart("redis-server", "-requirepass"),
      apart("keytool|jarsigner", "(?:store|key|deststore|srcstore)pass"),
      apart("ldap[a-z]{3,12}", "w"),
      apart("mongo(?:sh|dump|restore|export|import|stat|top)?", "p"),
      short("sqlcmd|bcp|mosquitto_(?:pub|sub|rr)", "P"),
      apart("openssl", "[kK]"),
      short("(?:un)?zip", "[A-Za-z]{0,8}?P"),
      `--from-literal(?:${GAP}|=)["']?[\\w.-]{1,80}=`,
    ].join("|"),
    "g",
  ),
  // `curl -u user:password`.
  new RegExp(
    `(?:\\s["']?(?:-u|--user)(?:${THEN}|=)|\\bcurl\\b[^;&|\\n]{0,400}?\\s["']?-u)["']?[^\\s:="'\`@/]{1,200}:`,
    "g",
  ),
  // `Authorization: Bearer x`, or any scheme; a scheme alone when what follows looks like a key.
  new RegExp(
    `\\bauthorization(?:${QUOTE})?[ \\t]{0,4}[:=][ \\t]{0,4}(?:${QUOTE})?(?:[a-z]{1,20}[ \\t]{1,4})?(?=[a-z0-9._~+/=-]{8})`,
    "gi",
  ),
  /\b(?:bearer[ \t]{1,20}(?=[a-z0-9._~+/=-]{8})|(?:basic|token)[ \t]{1,20}(?=[a-z._~+/=-]{0,100}\d[a-z0-9._~+/=-]{7}|[a-z._~+/=-]{24}))/gi,
];

/**
 * `senha do banco: x`, `chave de API (produção): x`. A sentence is often written so too:
 * what stands there counts only when it is no plain word.
 */
const OF_WHAT =
  "(?:[ \\t]{1,3}(?:d[aeo]s?|n[ao]s?|para|pra)(?:[ \\t]{1,3}[\\wÀ-ÿ\\u0300-\\u036f-]{1,40}){1,2})";
const IN_BRACKETS = "(?:[ \\t]{0,3}\\([^()\\n]{1,40}\\))";
const PORTUGUESE_PHRASE = new RegExp(
  `${PORTUGUESE}s?(?:${OF_WHAT}{1,2}${IN_BRACKETS}?|${IN_BRACKETS})[ \\t]{0,20}(?::|=(?![=>]))[ \\t]{0,20}`,
  "gi",
);
/** The number of a Brazilian invoice, which is called an access key and is no secret. */
export const INVOICE = /^\d{44}(?!\d)/;

const ADDRESS = /\b[a-z][a-z0-9+.-]{0,20}:\/\//gi;

/** Each password of a `scheme://user:password@host`; a user alone is no secret. */
function* passwordsInAddresses(text: string): Generator<Span> {
  for (const { index, 0: scheme } of text.matchAll(ADDRESS)) {
    const from = index + scheme.length;
    let colon = -1;
    let at = -1;
    for (let i = from; i < text.length && !/[\s/"'`]/.test(text[i] as string); i++) {
      if (text[i] === ":" && colon < 0) colon = i;
      else if (text[i] === "@") at = i;
    }
    if (colon < 0 || at <= colon + 1) continue;
    const held = text.slice(colon + 1, at);
    if (plain(held) || /^\$(?:\w+|\{[^}]*\}|\(.*\))$/.test(held)) continue;
    yield [colon + 1, at];
  }
}

/** The lines of each private key, as wide as a key's are, and its last one. */
function* linesOfKeys(text: string): Generator<Span> {
  for (const { index, 0: head } of text.matchAll(KEY)) {
    let at = index + head.length;
    for (let first = true; ; first = false) {
      KEY_LINE.lastIndex = at;
      const line = KEY_LINE.exec(text)?.[1];
      if (!line) break;
      const to = KEY_LINE.lastIndex;
      KEY_END.lastIndex = to;
      const short = line.length < 60;
      if (short && (first || !KEY_END.test(text))) break;
      yield [to - line.length, to];
      at = to;
    }
  }
}

/** What stands where a secret would and is none: a plain word of settings or of a program, or a path. */
const PLAIN =
  /^(?:true|false|null|undefined|none|yes|no|on|off|required|sim|n[ãa]o|nenhum[ao]?|vazi[ao]|opcional|obrigat[óo]ri[ao]|m[íi]nimo|m[áa]ximo|string|number|boolean|unknown|any|void|never|object|new|await|async|typeof|function|(?:this|self|process\.env|import\.meta\.env)\.\w+|[a-z]+(?:\[\])+|\d{1,4}|\[hidden\]|(?:\.{1,2}|~)\/.*|\/[a-z_.-]*|(?:\/[a-z][a-z0-9_.-]*){2,}\/?)$/i;
const plain = (word: string) => PLAIN.test(word) && !wordsOf(word).some(odd);

/** The words of a text, whatever a shell or a program would read between them. */
const wordsOf = (text: string) => text.split(/[\s"'`\\;&|<>(){}[\]$,=:/]+/);
const changes = (word: string) => word.match(/\d(?=[a-z])|[a-z](?=\d)/gi)?.length ?? 0;

/** Letters of both cases and digits: no plain word is written so. */
const random = (word: string) =>
  word.length >= 8 && /\d/.test(word) && /[A-Z]/.test(word) && /[a-z]/.test(word);

/** A word made by chance, not one a name with a number in it could be: `h8Zk2`, not `sha256` or `getV2`. */
const odd = (word: string) =>
  word
    .split(".")
    .some(
      (part) =>
        random(part.replace(/[-_]/g, "")) ||
        changes(part) > 2 ||
        (changes(part) === 2 && /\d\D*\d/.test(part)) ||
        /^[0-9a-f]{16,}$/i.test(part),
    );

/** Whether a word may be a secret: `hunter2`, `dXNlcjpw`, `a!b`; not `password`, `apiKey`, `x-auth`, `8080`. */
export function suspect(word: string): boolean {
  // An accent makes no word less plain.
  const letters = word
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[-_.?!*#]+/g, "");
  if (/^(?:\d{0,4}|[a-z]{1,40}|[A-Z]{1,40})$/.test(letters)) return false;
  if (!/^[A-Za-z]+$/.test(letters)) return true;
  return (
    (letters.match(/[a-z][A-Z]|[A-Z]{2}[a-z]/g)?.length ?? 0) > Math.max(2, letters.length / 5)
  );
}

/** How far the text after a name is read for what may be a secret. */
const REACH = 400;
/** A word, in quotes or not, up to a sign a shell would read. */
const WORD = /[^\s"'`\\;&|<>(){}$,]+/y;
/** An open quote, also one that is itself in another. */
const OPEN = /(?:\$?\\{0,3}["'])?/y;
const VARIABLES = /^(?:\$(?:\w+|\{\w+\}))+/;

/** Where the quote that was opened closes; a `\\` before it may say that it does not. */
function endOfQuote(line: string, close: string, escapes: boolean): number {
  for (let i = 0; i < line.length; i++) {
    if (line.startsWith(close, i)) return i;
    if (escapes && line[i] === "\\") i++;
  }
  return -1;
}

/** What a shell may still read as the same word, quotes with blanks in them too. */
const TAIL = /^(?:\\.|"(?:\\.|[^"\\])*"|'[^']*'|\S)*/;

/** What may be a secret of what stands at `at`, where a name or a flag says that one is. */
function valueAt(text: string, at: number, inner = false): Span | undefined {
  OPEN.lastIndex = at;
  const open = OPEN.exec(text)?.[0] ?? "";
  const from = at + open.length;
  WORD.lastIndex = from;
  const word = WORD.exec(text)?.[0] ?? "";
  // Longer than any plain word or path, and read once: not again at each name in it.
  if (word.length > REACH) return [from, from + word.length];
  const line = /^[^\n]*/.exec(text.slice(from, from + word.length + REACH))?.[0] ?? "";
  // What closes after it is no part of it.
  const found = (length: number): Span => {
    const held = line.slice(0, length).replace(/["'`,;)}\]]+$/, "");
    return [from, from + (held.length || length)];
  };
  const any = (part: string, is: (word: string) => boolean) => wordsOf(part).some(is);
  // It ends what was open before the name: `grep "password=" file`.
  if (open && /^(?:$|[\s;&|)])/.test(line)) return any(line, odd) ? found(line.length) : undefined;
  const close = open.replace("$", "");
  if (open && !inner && /^\$?\\{0,3}["']/.test(line)) {
    // It closed what was open before the name, and another opens: `"token: "'x'`.
    if (!line.startsWith(close)) return valueAt(text, from, true);
    // Nothing in it, unless the word goes on: `""x`, `"token: ""x"`.
    const after = line.slice(close.length);
    if (/^\$(?:\w|\{)/.test(after)) return valueAt(text, from + close.length, true);
    const closed = /^(?:$|[\s;&|),}\].:>/])/.test(after);
    return !closed || any(/^\S*/.exec(after)?.[0] ?? "", odd) ? found(line.length) : undefined;
  }
  const ends = open ? endOfQuote(line, close, open !== "'") : -1;
  const body = open
    ? line.slice(0, ends < 0 ? line.length : ends)
    : (/^(?:\\.|\S)*/.exec(line)?.[0] ?? "");
  // What a shell still reads as the same word after the quote: `'a'b`, `'a'\''b'`.
  const tail = ends < 0 ? "" : (TAIL.exec(line.slice(ends + close.length))?.[0] ?? "");
  const goesOn = /^[\w"'$\\`(]/.test(tail) && /\w/.test(tail);
  const whole = ends < 0 ? body.length : goesOn ? ends + close.length + tail.length : ends;
  const rest = () => (goesOn || any(tail, odd) ? found(whole) : undefined);
  // `NAME=` as an environment is written: what comes after is no program's text.
  const set = !open && /[A-Z0-9_]=$/.test(text.slice(Math.max(0, at - 2), at));

  const given = VARIABLES.exec(body)?.[0] ?? "";
  const more = body.slice(given.length || word.length);
  // In quotes, only what is all of it: `'4;x'` is no number.
  if (given || (plain(word) && !(open && /\w/.test(more)))) {
    // `4\;x`, `4,x`: a word that goes on.
    const on = (given ? /^\\/ : /^[\\,({$]/).test(more) && /\w/.test(more);
    const strict = set || !/^[/.&]/.test(more);
    return on || any(given, odd) || any(more, strict ? suspect : odd) ? found(whole) : rest();
  }
  // `${TOKEN:-x}`: once, or a text of nothing else would be read again at each name.
  const fallback = inner ? undefined : /^\$\{\w+:?[-=?+]/.exec(body)?.[0];
  if (fallback) return valueAt(text, from + fallback.length, true);
  // A list, an object, what a command says: `$(cat f)`, `{token}`.
  if (!word) {
    const runs = /^(?:\$\(|`)/.test(body);
    return any(line, odd) || (!runs && any(body, suspect)) ? found(line.length) : rest();
  }
  // A program's call: `getToken(raw)`; not `NAME=a(b`.
  if (!open && more[0] === "(" && /^[\w$.]+$/.test(word) && text[at - 1] !== "=")
    return any(body, odd) ? found(body.length) : undefined;
  return found(whole);
}

/** What a program calls something, with no digit in it: `Token`, `s.Secret`, `credentials::source`. */
const CALLED = /[A-Za-z_$]+(?:(?:\?\.|\.|::|->)[A-Za-z_$]+)*/y;
const SECRET_NAME = new RegExp(NAME, "i");

/**
 * Whether what is given at `at` to the name at `from` is only another name, in
 * a program's file. Never in quotes, in a comment or at an environment's `NAME=`;
 * and the sign a program goes on with must follow, as a text of several lines
 * has none. A plain word stays a secret: `password: secret,`.
 */
function nameInCode(text: string, from: number, at: number): boolean {
  const before = text.slice(text.lastIndexOf("\n", from - 1) + 1, from);
  if (/["'`#]|\/[/*]|^\s*\*|\$\{$/.test(before) || text[at - 1] === "=") return false;
  // `credentials::source;`: the name is what the path begins with.
  const path = text[at - 1] === ":" && /^:([A-Za-z_]+)[(;,<:]/.exec(text.slice(at, at + 80));
  if (path) return !odd(path[1] ?? "");
  CALLED.lastIndex = at;
  const name = CALLED.exec(text)?.[0] ?? "";
  const after = text.slice(at + name.length, at + name.length + 40);
  if (!name || odd(name)) return false;
  if (!SECRET_NAME.test(name) || !/[A-Z_]/.test(name.slice(0, -1))) return false;
  // `Secret{Value: "x"}`: what it is given is on the same line, and may be one.
  const given = /^[ \t]{0,20}([({<[][^\n]*)/.exec(text.slice(at + name.length, at + REACH))?.[1];
  if (given) {
    const all = /^[\w\s.,:;<>()[\]{}&*|?]*$/.test(given) && !/[({<[]$/.test(given.trimEnd());
    return all && !wordsOf(given).some(odd);
  }
  return (
    /^[ \t]{0,20}[,;)}\]]/.test(after) || (/[.:>]/.test(name) && /^[ \t\r]*(?:\n|$)/.test(after))
  );
}

/** `${secret:API_KEY}`: where one is kept, by its name. */
const isReference = (text: string, from: number, at: number) =>
  /\$\{$/.test(text.slice(Math.max(0, from - 2), from)) &&
  /^[A-Z][A-Z_]{0,80}\}/.test(text.slice(at, at + 90)) &&
  /^secrets?:$/i.test(text.slice(from, at));

/** Where secrets are in a text, by their look and by what comes before them. */
function* secretsOf(text: string, code = false): Generator<Span> {
  // A text of many lines in quotes may hold anything, a config's `password: x` too.
  const names = code && !/`|"""|'''|@\$?"|\bR"|\br#+"|<<[-~<]?["'A-Z]/.test(text);
  for (const { index, 0: key } of text.matchAll(KNOWN)) yield [index, index + key.length];
  yield* linesOfKeys(text);
  yield* passwordsInAddresses(text);
  for (const before of [...BEFORE_VALUE, PORTUGUESE_PHRASE]) {
    before.lastIndex = 0;
    for (let m = before.exec(text); m; m = before.exec(text)) {
      const at = m.index + m[0].length;
      const named =
        before === BEFORE_VALUE[0] &&
        ((names && nameInCode(text, m.index, at)) || isReference(text, m.index, at));
      const value = named || INVOICE.test(text.slice(at, at + 45)) ? undefined : valueAt(text, at);
      const said = before === PORTUGUESE_PHRASE && value && !suspect(text.slice(...value));
      const found = said ? undefined : value;
      if (found) yield found;
      before.lastIndex = Math.max(at, found?.[1] ?? 0);
    }
  }
}

/** In order, those that touch made one. */
function joined(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [from, to] of spans.toSorted((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** The shortest secret, or line of one, that is told from a word. */
const SHORTEST = 6;

function* placesOfLine(line: string, text: string): Generator<Span> {
  for (const { index, 0: it } of text.matchAll(anyCase(line))) yield [index, index + it.length];
}

const NEXT_LINE = /[ \t\r]*\n\s*/y;
/** Where `lines` end when they stand together from `at` on, indented or not, or each after a diff's sign. */
function endOf(lines: string[], text: string, at: number): number | undefined {
  let to = at + (lines[0]?.length ?? 0);
  for (const line of lines.slice(1)) {
    NEXT_LINE.lastIndex = to;
    if (!NEXT_LINE.test(text)) return undefined;
    to = NEXT_LINE.lastIndex;
    if (!text.startsWith(line, to) && /[-+]/.test(text[to] ?? ""))
      for (to++; text[to] === " " || text[to] === "\t"; ) to++;
    if (!text.startsWith(line, to)) return undefined;
    to += line.length;
  }
  return to;
}

/**
 * Each place a secret that is given is at. Of one of several lines, also each
 * line by itself: a text may have only some of them.
 */
function* placesOf(secret: string, text: string): Generator<Span> {
  const lines = secret.split("\n").flatMap((line) => line.trim() || []);
  for (const line of new Set(lines)) if (line.length >= SHORTEST) yield* placesOfLine(line, text);
  if (lines.length < 2) return;
  for (const [at] of placesOfLine(lines[0] as string, text)) {
    const to = endOf(lines, text, at);
    if (to !== undefined) yield [at, to];
  }
}

/**
 * Tells the secrets of what leaves the computer: those that are `known`, those
 * told by their look, and the values of names that say so. It cannot know every
 * secret; it takes a word too many for one before one too few.
 */
export function masking(known: Iterable<string> = []): Mask {
  const given = [...new Set([...known].flatMap(partsOf))].filter(
    (secret) => secret.trim().length >= SHORTEST,
  );
  function* found(text: string, code?: boolean): Generator<Span> {
    for (const secret of given) yield* placesOf(secret, text);
    yield* secretsOf(text, code);
  }
  function mask(text: string): string;
  function mask(text: string, as: "whole", code?: boolean): string | undefined;
  function mask(text: string, as?: "whole", code?: boolean): string | undefined {
    if (as) return found(text, code).next().done ? text : undefined;
    let out = "";
    let done = 0;
    for (const [from, to] of joined([...found(text)])) {
      out += text.slice(done, from) + HIDDEN;
      done = to;
    }
    return out + text.slice(done);
  }
  return mask;
}
/** With no secret given, those told by their look and their names. */
export const maskTold = masking();

const ENDS_IN_NAME = new RegExp(`${NAME}$`, "i");
/** Whether a field or a variable of this name holds a secret. */
export const namesSecret = (name: string): boolean => ENDS_IN_NAME.test(name);

/** Where the first `most` names of secrets in a text end; undefined when it has no more than that. */
export function endOfNames(text: string, most: number): number | undefined {
  let count = 0;
  for (const { index } of text.matchAll(new RegExp(NAME, "gi"))) if (++count > most) return index;
  return undefined;
}

/** The secrets an environment holds, by the names of its variables. */
export const secretsIn = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([name, held]) =>
    held && held.length >= 8 && !held.startsWith("/") && namesSecret(name) ? [held] : [],
  );
