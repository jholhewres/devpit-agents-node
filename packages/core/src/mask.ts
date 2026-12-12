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

type Value = { from: number; to: number; end: number };
const nothing = (at: number): Value => ({ from: at, to: at, end: at });

/** Whether the quote at `at` ends what its line began: `grep "password=" file`. */
function closes(text: string, at: number, quote: string): boolean {
  if (/[^\s),;\]}]/.test(text[at + 1] ?? "")) return false;
  const before = text.slice(Math.max(0, at - 2000), at);
  return before.slice(before.lastIndexOf("\n") + 1).split(quote).length % 2 === 0;
}

/**
 * The value that starts at `at`, without its quotes. It ends where a command
 * would start (`$(cmd)`, a backtick, an operator): the operator must see what
 * runs. Nothing for another variable, or a call in a program's text.
 */
function valueAt(text: string, at: number): Value {
  const [open = "", quote = ""] = /^\\{0,3}(["'])/.exec(text.slice(at, at + 4)) ?? [];
  if (open) {
    if (open === quote && closes(text, at, quote)) return nothing(at + 1);
    const from = at + open.length;
    let to = from;
    for (; to < text.length && text[to] !== "\n"; to++) {
      if (text.startsWith(open, to)) return { from, to, end: to + open.length };
      if (text[to] === quote) break;
      if (quote === '"' && (text[to] === "`" || text.startsWith("$(", to))) break;
      if (open === '"' && text[to] === "\\") to++;
    }
    to = Math.min(to, text.length);
    return { from, to, end: to };
  }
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
    // A sign after a `\` is a part of the word.
    end += text[end] === "\\" && /[;&|<>() ]/.test(text[end + 1] ?? "") ? 2 : 1;
  }
  if (text[end] === "(") return nothing(end);
  let to = end;
  while (to > at && /[,{}\]\\]/.test(text[to - 1] as string)) to--;
  return /\w/.test(text.slice(at, to)) ? { from: at, to, end } : nothing(end);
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

/**
 * What is hidden of a span with more than one word in it, or with a command's
 * signs: the words that look like a secret and, unless it reads as `commands`,
 * the first.
 */
function* wordsOf(text: string, [from, to]: Span, commands: boolean): Generator<Span> {
  const parts = [...text.slice(from, to).matchAll(/(?:[^\s;&|<>()`$]|\$(?!\())+/g)];
  for (const [i, { index, 0: part }] of parts.entries())
    if (part.length === to - from || (!commands && i === 0) || looksSecret(part))
      yield [from + index, from + index + part.length];
}

/** A word that calls something, or has a command's output in it: `name(a)`, `name(a,`, `$(cmd)`. */
const CALLS = /^[$\w.]*\((?:$|["'`[{]|\S*(?:\)(?!\w)|,$))|\$\(\S*\)|`\S*`/;

/**
 * In a file, a sign that would end a value for a shell may be a part of it:
 * what looks like a secret in the rest of the word that starts at `at`. Short
 * parts too, unless the value was `whole` or the word calls something; one
 * that a shell would run has to look the more like a password.
 */
function* pastSigns(text: string, at: number, whole: boolean): Generator<Span> {
  const word = /^\S*/.exec(text.slice(at, at + 400))?.[0] ?? "";
  const short = !whole && !CALLS.test(word);
  for (const { index, 0: part } of word.matchAll(/[^"'`;&|<>(),{}\\]+/g)) {
    if (!/\d/.test(part)) continue;
    const runs = /(?:[;&|`<>]|\$\()$/.test(word.slice(Math.max(0, index - 2), index));
    const odd = /^[^-/.][^/.]{2,}$/.test(part) && /[a-z]/i.test(part);
    const mixed = /[a-z]/.test(part) && /[A-Z]/.test(part);
    if (looksSecret(part) || (short && odd && (mixed || !runs)))
      yield [at + index, at + index + part.length];
  }
}

/** Whether a value under a secret's name reads as commands: `"curl x | sh"`. */
const readsAsCommand = (held: string) => /\s/.test(held) && /[|;`]|&&|\$\(/.test(held);

/** Where secrets are in a text, by their look and by what comes before them. */
function* secretsOf(text: string, command: boolean): Generator<Span> {
  for (const m of text.matchAll(KNOWN)) yield [m.index, m.index + m[0].length];
  yield* linesOfKeys(text);
  for (const span of passwordsInAddresses(text))
    if (!PLAIN.test(text.slice(...span))) yield* wordsOf(text, span, false);
  for (const part of PARTS)
    for (const { index, 1: before = "", 2: held = "" } of text.matchAll(part)) {
      const at = index + before.length;
      if (!PLAIN.test(held)) yield* wordsOf(text, [at, at + held.length], false);
    }
  for (const before of BEFORE_VALUE) {
    before.lastIndex = 0;
    for (let m = before.exec(text); m; m = before.exec(text)) {
      const at = before.lastIndex;
      const { from, to, end } = valueAt(text, at);
      const held = text.slice(from, to);
      if (!PLAIN.test(held) && !(/^pwd$/i.test(m[1] ?? "") && /^[~/]/.test(held)))
        yield* !command && readsAsCommand(held)
          ? wordsOf(text, [from, to], true)
          : [[from, to] as Span];
      // Quoted, and up to its closing quote: what comes after is something else.
      if (!command) yield* pastSigns(text, at, from > at && end > to);
      before.lastIndex = Math.max(at, end);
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
