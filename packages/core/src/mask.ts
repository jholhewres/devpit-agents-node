/** A part of a text: where it starts and where it ends. */
type Span = [from: number, to: number];

/** What stands for a secret in text that leaves the computer. */
export const HIDDEN = "[hidden]";

/**
 * Hides the secrets of a text. What the operator decides on must show all that
 * would run, so a `command` is told as it is or not at all, and of a `file`
 * (as many lines after as before) only what no shell runs by itself is hidden:
 * undefined when that cannot be said of all that may be a secret.
 */
export interface Mask {
  (text: string): string;
  (text: string, as: "command" | "file"): string | undefined;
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
 */
const NAME =
  "(?:password|passwd|passphrase|(?<![A-Za-z])(?:(?:ssh|db|pg|my|ftp|smtp|mail|user|admin|root|redis|rsync|svn)?pass(?!w|phrase)|pwd)|secret|token|credential|cookie|(?:api|access|private|auth|signing|encryption)[-_]?key)" +
  "(?!i[sz]|s?[-_]?(?:per|type|count|limit|url|uri|file|path|name|expir|ttl|max|min|id|field|len|policy|command|cmd|helper|program|process|eval|exec|export|script|hook|refresh|run)(?![a-z]{3}))[A-Za-z0-9_]{0,32}";
/** A quote, also as it is written inside another one. */
const QUOTE = "\\\\{0,3}[\"']";
/** Between words of one line; a line that ends in `\` goes on in the next. */
const GAP = "(?:[ \\t]|\\\\\\r?\\n){1,20}";
/** After a flag, which may be in quotes, or one of a list of words. */
const THEN = `(?:${QUOTE})?(?:${GAP}|[ \\t]{0,20},\\s{0,40})`;
/** A short flag of the programs that are named, its value right after it or apart. */
const short = (programs: string, flag: string) =>
  `\\b(?:${programs})\\b[^;&|\\n]{0,200}?[ \\t]["']?-${flag}(?:${THEN}|=|(?=[^\\s"',=]))`;
/** A short flag whose value is always apart. */
const apart = (programs: string, flag: string) =>
  `\\b(?:${programs})\\b[^;&|\\n]{0,200}?[ \\t]["']?-${flag}${THEN}`;
/** What comes right before a secret, whose own text is read by `valueAt`. */
const BEFORE_VALUE = [
  // A name and its value, in a shell, a JSON, an env or a settings file.
  new RegExp(
    `${NAME}(?:${QUOTE})?(?:[ \\t]{0,20}:[ \\t]{0,20}|[ \\t]{0,20}=(?:\\\\\\r?\\n)?[ \\t]{0,20})`,
    "gi",
  ),
  // A flag and its value.
  new RegExp(`(?<=(?:^|[\\s"'])--?[A-Za-z0-9-]{0,40})${NAME}${THEN}(?!-)`, "gim"),
  // Those of a few programs whose flags say nothing by their name.
  new RegExp(
    [
      "\\bsshpass[ \\t]{1,20}[\"']?-p[\"']?[ \\t]{0,20}",
      apart(
        "(?:docker|podman|nerdctl|buildah|skopeo|helm[ \\t]{1,20}registry)[ \\t]{1,20}login",
        "p",
      ),
      `\\blogin\\b[^;&|\\n]{0,200}?[ \\t]-p=`,
      "\\b(?:mysql(?:dump|admin)?|mariadb(?:-dump|-admin)?|7z[ar]?)\\b[^;&|\\n]{0,200}?[ \\t][\"']?-p(?=[^\\s\"'])",
      apart("redis-cli", "a"),
      apart("ldap[a-z]{3,12}", "w"),
      apart("mongo(?:sh|dump|restore|export|import|stat|top)?", "p"),
      short("sqlcmd|bcp|mosquitto_(?:pub|sub|rr)", "P"),
      apart("openssl", "[kK]"),
      short("(?:un)?zip", "[A-Za-z]{0,8}P"),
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

const ADDRESS = /\b[a-z][a-z0-9+.-]{0,20}:\/\//gi;

/** Each password of a `scheme://user:password@host`; a user alone is no secret. */
function* passwordsInAddresses(text: string): Generator<Found> {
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
    yield { from: colon + 1, to: at, sure: ONE_WORD.test(held) };
  }
}

/** The lines of each private key, as wide as a key's are, and its last one. */
function* linesOfKeys(text: string): Generator<Found> {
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
      // A line by itself is what a shell runs.
      yield { from: to - line.length, to, sure: false };
      at = to;
    }
  }
}

/** What stands where a secret would and is none: a plain word of settings or of a program, or a path. */
const PLAIN =
  /^(?:true|false|null|undefined|none|yes|no|on|off|required|string|number|boolean|unknown|any|void|never|object|new|await|async|typeof|function|(?:this|self|process\.env|import\.meta\.env)\.\w+|[a-z]+(?:\[\])+|\d{1,4}|\[hidden\]|(?:\.{1,2}|~)\/.*|\/[a-z_.-]*|(?:\/[a-z][a-z0-9_.-]*){2,}\/?)$/i;
const plain = (word: string) => PLAIN.test(word) && !wordsOf(word).some(odd);

/** The words of a text, whatever a shell or a program would read between them. */
const wordsOf = (text: string) => text.split(/[\s"'`\\;&|<>(){}[\]$,=:/]+/);
const changes = (word: string) => word.match(/\d(?=[a-z])|[a-z](?=\d)/gi)?.length ?? 0;

/** Letters of both cases and digits: no program, package or plain word is written so. */
const random = (word: string) =>
  word.length >= 8 &&
  /\d/.test(word) &&
  /[A-Z]/.test(word) &&
  /[a-z]/.test(word) &&
  !/^-|[/.]/.test(word);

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
function suspect(word: string): boolean {
  const letters = word.replace(/[-_.?!*#]+/g, "");
  if (/^(?:\d{0,4}|[a-z]{1,40}|[A-Z]{1,40})$/.test(letters)) return false;
  if (!/^[A-Za-z]+$/.test(letters)) return true;
  return (
    (letters.match(/[a-z][A-Z]|[A-Z]{2}[a-z]/g)?.length ?? 0) > Math.max(2, letters.length / 5)
  );
}

/** A part of a text that may hold a secret. `sure`: hiding it in a file hides nothing that runs by itself. */
type Found = { from: number; to: number; sure: boolean };

/** How far the text after a name is read for what may be a secret. */
const REACH = 400;
/** One word to any shell, in quotes or not: nothing in it runs by itself. */
const WORD = /[^\s"'`\\;&|<>(){}$,]+/y;
const ONE_WORD = /^[^\s"'`\\;&|<>(){}$,]+$/;
/** An open quote, also one that is itself in another. */
const OPEN = /(?:\$?\\{0,3}["'])?/y;
const VARIABLES = /^(?:\$(?:\w+|\{\w+\}))+/;

/**
 * Whether what stands at `at`, after the `before` that says it is a secret,
 * is the same word to a shell, or one given to a program, however the lines
 * around it are quoted. What comes after a blank may be a command of its own:
 * `TOKEN= x`, `A=token: x`, `alias token=x`.
 */
function sameWord(text: string, start: number, at: number): boolean {
  const before = text.slice(start, at);
  const line = /[^\n]*$/.exec(text.slice(Math.max(0, start - 200), start))?.[0] ?? "";
  const [word = ""] = /\S*$/.exec(line) ?? [];
  if (/\balias\b/.test(line) || /^["'`(]?[~\w.-]*\/[\w./-]*$/.test(word)) return false;
  if (!/\s$/.test(before)) return true;
  if (/\s[:=][ \t]+$/.test(before)) return true;
  if (!/:[ \t]+$/.test(before) || /[<>]\s*$/.test(line)) return false;
  if (text[start - line.length - 2] === "\\") return false;
  // Nothing in the word it is a part of may end a quote or set a variable.
  const [quote = ""] = /["'](?=[ \t]*:)/.exec(before) ?? [];
  const name = word.replace(/[\w.-]*$/, "");
  return name.endsWith(quote) && !/["'`)}\\=<>]/.test(name.slice(0, name.length - quote.length));
}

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

/** What may be a secret of what stands at `at`; `fixed` when its first word is the `sameWord`. */
function valueAt(
  text: string,
  at: number,
  fixed: boolean,
  command: boolean,
  inner = false,
): Found | undefined {
  OPEN.lastIndex = at;
  const open = OPEN.exec(text)?.[0] ?? "";
  const from = at + open.length;
  WORD.lastIndex = from;
  const word = WORD.exec(text)?.[0] ?? "";
  const line = /^[^\n]*/.exec(text.slice(from, from + word.length + REACH))?.[0] ?? "";
  const doubt = (length: number): Found => ({ from, to: from + length, sure: false });
  const any = (part: string, is: (word: string) => boolean) => wordsOf(part).some(is);
  // It ends what was open before the name: `grep "password=" file`.
  if (open && /^(?:$|[\s;&|)])/.test(line)) return any(line, odd) ? doubt(line.length) : undefined;
  const close = open.replace("$", "");
  const ends = open ? endOfQuote(line, close, open !== "'") : -1;
  const body = open
    ? line.slice(0, ends < 0 ? line.length : ends)
    : (/^(?:\\.|\S)*/.exec(line)?.[0] ?? "");
  // What a shell still reads as the same word after the quote: `'a'b`, `'a'\''b'`.
  const tail = ends < 0 ? "" : (TAIL.exec(line.slice(ends + close.length))?.[0] ?? "");
  const whole = ends < 0 ? body.length : /\w/.test(tail) ? ends + close.length + tail.length : ends;
  const goesOn = /^[\w"'$\\`(]/.test(tail);
  const rest = () => {
    if (command ? /^[\w"'$\\`(]/.test(tail) && /\w/.test(tail) : goesOn && any(tail, suspect))
      return doubt(whole);
    return any(tail, odd) ? doubt(whole) : undefined;
  };
  const set = !open && /[A-Z0-9_]=$/.test(text.slice(Math.max(0, at - 2), at));

  const given = VARIABLES.exec(body)?.[0] ?? "";
  const more = body.slice(given.length || word.length);
  // In quotes, only what is all of it: `'4;x'` is no number.
  if (given || (plain(word) && !(open && /\w/.test(more)))) {
    // `4\;x`, and of a command `4,x`: a word that goes on.
    const on = (command && !given ? /^[\\,({$]/ : /^\\/).test(more) && /\w/.test(more);
    const strict = set || (command && !/^[/.&]/.test(more));
    return on || any(given, odd) || any(more, strict ? suspect : odd) ? doubt(whole) : rest();
  }
  // `${TOKEN:-x}`: once, or a text of nothing else would be read again at each name.
  const fallback = inner ? undefined : /^\$\{\w+:?[-=?+]/.exec(body)?.[0];
  if (fallback) return valueAt(text, from + fallback.length, fixed, command, true);
  // A list, an object, what a command says: `$(cat f)`, `{token}`.
  if (!word) {
    if (/^(?:\$\(|`)/.test(body)) return any(line, odd) ? doubt(line.length) : undefined;
    return any(body, command || set ? suspect : odd) || any(line, odd)
      ? doubt(line.length)
      : undefined;
  }
  // A program's call: `getToken(raw)`.
  if (
    !open &&
    !set &&
    more[0] === "(" &&
    /^[\w$.]+$/.test(word) &&
    !(command && fixed && /=$/.test(text.slice(at - 1, at)))
  )
    return any(body, odd) ? doubt(body.length) : undefined;
  if (command) return doubt(whole);
  if (any(more, suspect)) return doubt(whole);
  if (open && /\w/.test(more)) return doubt(whole);
  const found = { from, to: from + word.replace(/[\]:]+$/, "").length, sure: true };
  if (fixed || random(word)) return rest() ?? found;
  return any(word, suspect) ? doubt(whole) : rest();
}

/** Where secrets are in a text, by their look and by what comes before them. */
function* secretsOf(text: string, command: boolean): Generator<Found> {
  for (const { index, 0: key } of text.matchAll(KNOWN)) {
    const before = text[index - 1] ?? "";
    const sure = !key.includes("/") && !/[/.]/.test(before) && (random(key) || /[=:]/.test(before));
    yield { from: index, to: index + key.length, sure };
  }
  yield* linesOfKeys(text);
  yield* passwordsInAddresses(text);
  for (const before of BEFORE_VALUE) {
    before.lastIndex = 0;
    for (let m = before.exec(text); m; m = before.exec(text)) {
      const at = m.index + m[0].length;
      const found = valueAt(text, at, sameWord(text, m.index, at), command);
      if (found) yield found;
      before.lastIndex = Math.max(at, found?.to ?? 0);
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
  for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + line.length))
    yield [at, at + line.length];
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

/** The text without those parts; with `lines`, each line of them by itself. */
function without(text: string, spans: Span[], lines = false): string {
  let out = "";
  let done = 0;
  for (const [from, to] of joined(spans)) {
    const part = lines ? text.slice(from, to).split("\n") : ["x"];
    out += text.slice(done, from) + part.map((l) => (l.trim() ? HIDDEN : l)).join("\n");
    done = to;
  }
  return out + text.slice(done);
}

/**
 * Hides, in what leaves the computer, the secrets that are `known`, those told
 * by their look, and the values of names that say so. It cannot know every
 * secret; it hides a word too many before one too few.
 */
export function masking(known: Iterable<string> = []): Mask {
  const given = [...new Set(known)].filter((secret) => secret.trim().length >= SHORTEST);
  function mask(text: string): string;
  function mask(text: string, as: "command" | "file"): string | undefined;
  function mask(text: string, as?: "command" | "file"): string | undefined {
    const told = without(
      text,
      given.flatMap((secret) => [...placesOf(secret, text)]),
      as === "file",
    );
    if (as === "command" && told !== text) return undefined;
    const spans: Span[] = [];
    for (const { from, to, sure } of secretsOf(told, as === "command")) {
      if (as === "command" || (as === "file" && !sure)) return undefined;
      spans.push([from, to]);
    }
    return without(told, spans);
  }
  return mask;
}
/** With no secret given, those told by their look and their names. */
export const maskTold = masking();

const ENDS_IN_NAME = new RegExp(`${NAME}$`, "i");
/** Whether a field or a variable of this name holds a secret. */
export const namesSecret = (name: string): boolean => ENDS_IN_NAME.test(name);

/** The secrets an environment holds, by the names of its variables. */
export const secretsIn = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([name, held]) =>
    held && held.length >= 8 && !held.startsWith("/") && namesSecret(name) ? [held] : [],
  );
