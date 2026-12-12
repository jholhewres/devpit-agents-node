/** A part of a text: where it starts and where it ends. */
type Span = [from: number, to: number];

/** What stands for a secret in text that leaves the computer. */
export const HIDDEN = "[hidden]";

/**
 * Hides the secrets of a text: of a `command`, all that is under a secret's
 * name; as `lines`, with as many lines after as before.
 */
export type Mask = (text: string, as?: "command" | "lines") => string;
/** With no secret given, those told by their look and their names. */
export const maskTold: Mask = (text, as) => maskSecrets(text, { as });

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
/** What comes right before a secret, whose own text is read by `valueAt`. */
const BEFORE_VALUE = [
  // A name and its value, in a shell, a JSON, an env or a settings file.
  new RegExp(
    `(${NAME})(?:${QUOTE})?(?:[ \\t]{0,20}:[ \\t]{0,20}|[ \\t]{0,20}=(?:\\\\\\r?\\n)?[ \\t]{0,20})`,
    "gi",
  ),
  // A flag and its value.
  new RegExp(`(?<=(?:^|[\\s"'])--?[A-Za-z0-9-]{0,40})(${NAME})${GAP}(?!-)`, "gim"),
  // Those of a few programs whose flags say nothing by their name.
  new RegExp(
    [
      "\\bsshpass[ \\t]{1,20}-p[ \\t]{0,20}",
      `\\b(?:docker|podman|nerdctl|buildah|skopeo|helm[ \\t]{1,20}registry)[ \\t]{1,20}login\\b[^;&|\\n]{0,200}?[ \\t]-p(?:${GAP}|=)`,
      "\\b(?:mysql(?:dump|admin)?|mariadb(?:-dump|-admin)?|7z[ar]?)\\b[^;&|\\n]{0,200}?[ \\t]-p(?=\\S)",
      `\\bredis-cli\\b[^;&|\\n]{0,200}?[ \\t]-a${GAP}`,
      `\\bldap[a-z]{3,12}\\b[^;&|\\n]{0,200}?[ \\t]-w${GAP}`,
      `\\bmongo(?:sh|dump|restore|export|import|stat|top)?\\b[^;&|\\n]{0,200}?[ \\t]-p${GAP}`,
      "\\b(?:sqlcmd|bcp|mosquitto_(?:pub|sub|rr))\\b[^;&|\\n]{0,200}?[ \\t]-P[ \\t]{0,20}(?=\\S)",
      `\\bopenssl\\b[^;&|\\n]{0,200}?[ \\t]-[kK]${GAP}`,
      "\\b(?:un)?zip\\b[^;&|\\n]{0,200}?[ \\t]-[A-Za-z]{0,8}P[ \\t]{0,20}(?=\\S)",
      `--from-literal(?:${GAP}|=)[\\w.-]{1,80}=`,
    ].join("|"),
    "g",
  ),
];

/** What comes before a secret that is a part of a word, or the word after. */
const PARTS = [
  // `curl -u user:password`.
  new RegExp(
    `((?:\\s(?:-u|--user)(?:${GAP}|=)|\\bcurl\\b[^;&|\\n]{0,400}?\\s-u)["']?[^\\s:="'$\`@/]{1,200}:)((?!\\$[\\w{(])(?:[^\\s/@"'$\`]|\\$(?!\\())+)`,
    "g",
  ),
  // `Authorization: Bearer x`, or any scheme; a scheme alone when what follows looks like a key.
  new RegExp(
    `(\\bauthorization(?:${QUOTE})?[ \\t]{0,4}[:=][ \\t]{0,4}(?:${QUOTE})?(?:[a-z]{1,20}[ \\t]{1,4})?)([a-z0-9._~+/=-]{8,})`,
    "gi",
  ),
  /(\b(?:bearer[ \t]{1,20}|(?:basic|token)[ \t]{1,20}(?=[a-z._~+/=-]{0,100}\d|[a-z._~+/=-]{24})))([a-z0-9._~+/=-]{8,})/gi,
];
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
    if (colon < 0 || at <= colon + 1 || /^\$[\w{(]/.test(text.slice(colon + 1, colon + 3)))
      continue;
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

/** What stands where a secret would and is none: a plain word of settings or of a program, another variable, a path. */
const PLAIN =
  /^(?:|true|false|null|undefined|none|yes|no|on|off|required|string|number|boolean|unknown|any|void|never|object|new|await|async|typeof|function|(?:this|self|process\.env|import\.meta\.env)\.\w+|\d{1,4}|\$\w+|\$\{\w+\}|(?:\.{1,2}|~)\/.*|(?:\/[a-z][a-z0-9_.-]*){2,}\/?)$/i;

/** A variable as a shell names it: in single quotes anything else after a `$` is the value itself. */
const VARIABLE = /^\$(?:[A-Z_]+|\{[A-Z_]+\})$/;

/** A value's text, where what it was written with ends, and whether that was in quotes. */
type Value = { from: number; to: number; end: number; quoted?: true };
const nothing = (at: number): Value => ({ from: at, to: at, end: at });

/**
 * The quote a place in a text is inside of, as a shell reads its line; asked
 * of places in order. What lines before it left open is not known: a text may
 * be a part of a file.
 */
function quotesOf(text: string): (at: number) => string {
  let pos = 0;
  let inside = "";
  let escapes = true;
  return (at) => {
    for (; pos < at; pos++) {
      const c = text[pos] as string;
      if (c === "\n") [inside, escapes] = ["", true];
      else if (c === "\\" && escapes) pos++;
      else if (c === inside) [inside, escapes] = ["", true];
      else if (!inside && (c === "'" || c === '"'))
        [inside, escapes] = [c, c === '"' || text[pos - 1] === "$"];
    }
    return inside;
  };
}

/**
 * The value that starts at `at`, without its quotes; `outer` is the quote it is
 * inside of, and `assigned` says a `=` is before it. It ends where a shell would
 * run something (`$(cmd)`, a backtick, an operator). Nothing for another
 * variable, or a call in a program's text.
 */
function valueAt(text: string, start: number, outer: string, assigned: boolean): Value {
  const [open = "", signs = "", quote = ""] =
    /^(\$?\\{0,3})(["'])/.exec(text.slice(start, start + 5)) ?? [];
  const escaped = signs.replace("$", "").length % 2 === 1;
  // `grep "password=" file`: it ends what was open before the name.
  const ends = quote !== "" && quote === outer && (outer === "'" || !escaped);
  // `NAME=\"`, outside any quote: a sign of the value like another.
  const sign = escaped && !outer && assigned;
  if (open && !ends && !sign) {
    const from = start + open.length;
    const close = open.replace("$", "");
    let to = from;
    for (; to < text.length && text[to] !== "\n"; to++) {
      if (text.startsWith(close, to)) return { from, to, end: to + close.length, quoted: true };
      if (text[to] === quote) break;
      // What it is all inside of ends here.
      if (text[to] === outer) break;
      if (quote === '"' && (text[to] === "`" || text.startsWith("$(", to))) break;
      const escapes = open === '"' || open[0] === "$" || outer === '"';
      if (escapes && text[to] === "\\" && !(outer === "'" && text[to + 1] === outer)) to++;
    }
    to = Math.min(to, text.length);
    return { from, to, end: to, quoted: true };
  }
  const at = start + open.length;
  if (text[at] === "$") return nothing(at);
  // `token={token}`, `{name: …}`: a program's text, unless it looks like a secret.
  if (
    text[at] === "{" &&
    !looksSecret(/^[^\s"'`;&|<>(),{}=:]*/.exec(text.slice(at + 1, at + 201))?.[0] ?? "")
  )
    return nothing(at);
  let end = at;
  while (end < text.length && !/[\s"'`;&|<>()]/.test(text[end] as string)) {
    if (text[end] === "$" && text[end + 1] === "(") break;
    end++;
  }
  if (text[end] === "(" && text[end - 1] !== "\\") return { from: at, to: at, end };
  let to = end;
  while (to > at && /[,{}\]\\]/.test(text[to - 1] as string)) to--;
  return /\w/.test(text.slice(at, to)) ? { from: at, to, end } : { from: at, to: at, end };
}

/** One quote from its start to its end, as a shell reads it. */
const QUOTED = /^(?:\$?"(?:\\.|[^"\\])*"|\$'(?:\\.|[^'\\])*'|'[^']*')/;

/**
 * Where a word that has come to `end` ends, as a shell reads it: it goes on
 * with a sign after a `\`, and with one more quote. Not past some hundreds of
 * characters, or a text of nothing else would be read again at each name.
 */
function wordEnd(text: string, end: number, outer: string): number {
  for (let at = end; ; ) {
    const rest = text.slice(at, at + 400);
    const [quoted = ""] = QUOTED.exec(rest) ?? [];
    const quote = quoted.at(-1);
    const more =
      (quote !== outer && quoted) ||
      /^\\[^\n]/.exec(rest)?.[0] ||
      (at > end && /^[^\s"'`;&|<>()\\$]+/.exec(rest)?.[0]);
    if (!more || at - end > 400) return at;
    at += more.length;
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

/** What a part of a text looks like when it is a secret and no word, program, flag or path. */
const looksSecret = (part: string) =>
  (/^[^-/{.][^/{.]{7,}$/.test(part) &&
    /\d/.test(part) &&
    /[A-Z]/.test(part) &&
    /[a-z]/.test(part)) ||
  /^[A-Za-z0-9+=_]{24,}$/.test(part);

/** What is hidden of a password before an `@` or after a `user:`: its first word, and what looks like a secret. */
function* wordsOf(text: string, [from, to]: Span): Generator<Span> {
  for (const { index, 0: part } of text.slice(from, to).matchAll(/(?:[^\s;&|<>()`$]|\$(?!\())+/g))
    if (index === 0 || part.length === to - from || looksSecret(part))
      yield [from + index, from + index + part.length];
}

/** After one of these a shell runs what comes, or writes to it. */
const SIGNS = /[;&|<>`]|\$\(/;
/** A word as a shell runs it: `npx`, `python3`, `-c`. */
const PROGRAM = /^(?:-.*|[a-z][a-z_-]*\d{0,2})$/;

/** Whether a word has a command's output in it: `$(cmd)`, or a pair of backticks. */
function runsWithin(word: string): boolean {
  const at = word.indexOf("$(");
  return (at >= 0 && word.lastIndexOf(")") > at) || word.indexOf("`") !== word.lastIndexOf("`");
}

/** Whether a word reads as a program's call: `name(a)`, `name(a,`, `name("a`. */
function calls(word: string): boolean {
  const open = /^[$\w.]*\(/.exec(word)?.[0].length;
  const given = word.slice(open);
  return open !== undefined && (!given || /^["'`[{]|\)(?!\w)|,$/.test(given));
}

/**
 * What is hidden, in a file, of a value with a shell's signs in it. They may be
 * a part of the password or end it, and then what comes after runs: that has to
 * be read, so there only what no program, path or flag looks like is hidden.
 * `first`: the part it starts with is hidden whatever it looks like, or is
 * `glued` to what was, or `runs` too. `loose`: so are short parts, as no command and no call is in it.
 */
function* amongSigns(
  text: string,
  from: number,
  to: number,
  { first, loose }: { first?: "hidden" | "glued" | "runs" | undefined; loose: boolean },
): Generator<Span> {
  const all = text.slice(from, to);
  if (first !== "hidden" && !/\d/.test(all)) return;
  let last = 0;
  let runs = first === "runs";
  // Whether it is still the word the value began: nothing in it runs, whatever it looks like.
  let same = first === "glued" || first === "hidden";
  for (const { index, 0: part } of all.matchAll(/[^\s"'`;&|<>(),{}\\]+/g)) {
    runs ||= /[\s;&|<>`]/.test(all.slice(last, index)) || all.startsWith("$(", index - 2);
    same &&= !runs;
    last = index + part.length;
    const odd =
      (same || /^[^/.]{3,}$/.test(part)) &&
      /\d/.test(part) &&
      /[a-z]/i.test(part) &&
      !/^\$\w+$/.test(part) &&
      !all.startsWith("${", index - 2);
    if (
      (first === "hidden" && index === 0) ||
      (/\d/.test(part) && looksSecret(part)) ||
      (loose && odd && !(runs && PROGRAM.test(part.replace(/\$.*/, ""))))
    )
      yield [from + index, from + last];
  }
}

/** `NAME=` as an environment is written: what comes after is no program's text. */
const ASSIGNED = /(?:^|[^\w$.])[A-Z][A-Z0-9_]*=$/;
/** `NAME= x`: a shell runs the `x`; a settings file may mean the value. */
const APART = /\w["']?=(?:\\\r?\n)?[ \t]+$/;

/** What is hidden, in a file, of what stands at `at` after the secret's name that `before` ends in. */
function* inFile(
  text: string,
  at: number,
  { before, outer, value, plain }: { before: string; outer: string; value: Value; plain: boolean },
): Generator<Span> {
  const { from, to, end, quoted } = value;
  const held = text.slice(from, to);
  const word = /^(?:\\ |\S)*/.exec(text.slice(at, at + 200))?.[0] ?? "";
  // Quoted, and the word ends with the quote: what comes after is something else.
  const whole = quoted && end > to && !/[\w"'\\$`(]/.test(text[end] ?? "");
  const till = whole ? to : Math.max(to, at + word.length, quoted ? wordEnd(text, end, outer) : 0);
  const code = calls(word) && !ASSIGNED.test(text.slice(Math.max(0, at - 80), at));
  const loose = !runsWithin(held) && !runsWithin(word) && !code;
  if (APART.test(before) && !plain) {
    const alone = /^[ \t]*(?:,|\r?\n|$)/.test(text.slice(end, end + 200));
    const named = /[/.\s]/.test(held) || !(alone && (quoted || /\d/.test(held)));
    yield* amongSigns(text, from, till, { first: named ? "runs" : "hidden", loose });
  } else if (plain || !(SIGNS.test(held) || /^\s/.test(held))) {
    if (!plain) yield [from, to] as Span;
    yield* amongSigns(text, to, till, { first: to > from ? "glued" : undefined, loose });
  } else {
    // `"curl x | sh"`, `"./x;y"`: there are words, or a path, before the sign.
    const head = held.slice(0, held.search(SIGNS));
    const command = /\s|^[~.]{0,2}\/|^[a-z_.-]+\/[a-z_./-]+$/.test(head);
    yield* amongSigns(text, from, till, { first: command ? "runs" : "hidden", loose });
  }
}

/** Where secrets are in a text, by their look and by what comes before them. */
function* secretsOf(text: string, command: boolean): Generator<Span> {
  for (const m of text.matchAll(KNOWN)) yield [m.index, m.index + m[0].length];
  yield* linesOfKeys(text);
  for (const span of passwordsInAddresses(text))
    if (!PLAIN.test(text.slice(...span))) yield* wordsOf(text, span);
  for (const part of PARTS)
    for (const { index, 1: before = "", 2: held = "" } of text.matchAll(part)) {
      const at = index + before.length;
      if (!PLAIN.test(held)) yield* wordsOf(text, [at, at + held.length]);
    }
  for (const before of BEFORE_VALUE) {
    before.lastIndex = 0;
    const quoteAt = quotesOf(text);
    for (let m = before.exec(text); m; m = before.exec(text)) {
      const at = before.lastIndex;
      const outer = quoteAt(at);
      const value = valueAt(text, at, outer, /=(?:\\\r?\n)?[ \t]*$/.test(m[0]));
      const held = text.slice(value.from, value.to);
      const literal = held[0] === "$" && text[value.from - 1] === "'" && !VARIABLE.test(held);
      const plain =
        (PLAIN.test(held) && !literal) || (/^pwd$/i.test(m[1] ?? "") && /^[~/]/.test(held));
      if (!command) yield* inFile(text, at, { before: m[0], outer, value, plain });
      else {
        // Told whole or not at all, so what is in doubt is a secret.
        const told = value.quoted ? value.end : value.to;
        const tail = text.slice(told, wordEnd(text, told, outer));
        // Not for `"$DIR"/file`.
        const more = /\w/.test(tail) && !/^[/.]/.test(tail);
        if (!plain || more) yield [value.from, more ? told + tail.length : value.to];
      }
      before.lastIndex = Math.max(at, value.end);
    }
  }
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

/**
 * Text with the secrets in it hidden, for what leaves the computer: those
 * given, those told by their look, and the values of names that say so. It
 * cannot know every secret; it hides a word too many before one too few. A
 * value that reads as commands stays to be read, unless the text is a `command`,
 * which is told whole or not at all.
 */
export function maskSecrets(
  text: string,
  { known = [], as }: { known?: Iterable<string>; as?: "command" | "lines" | undefined } = {},
): string {
  const given: Span[] = [];
  for (const secret of new Set(known))
    if (secret.trim().length >= SHORTEST) given.push(...placesOf(secret, text));
  const inLines = (part: string) =>
    part
      .split("\n")
      .map((line) => (line.trim() ? HIDDEN : line))
      .join("\n");
  let out = "";
  let done = 0;
  for (const [from, to] of joined([...given, ...secretsOf(text, as === "command")])) {
    out += text.slice(done, from) + (as === "lines" ? inLines(text.slice(from, to)) : HIDDEN);
    done = to;
  }
  return out + text.slice(done);
}

const ENDS_IN_NAME = new RegExp(`${NAME}$`, "i");
/** Whether a field or a variable of this name holds a secret. */
export const namesSecret = (name: string): boolean => ENDS_IN_NAME.test(name);

/** The secrets an environment holds, by the names of its variables. */
export const secretsIn = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([name, held]) =>
    held && held.length >= 8 && !held.startsWith("/") && namesSecret(name) ? [held] : [],
  );
