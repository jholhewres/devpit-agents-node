import { readShell, type ShellReading, type Span } from "./shell.ts";

/** What stands for a secret in text that leaves the computer. */
export const HIDDEN = "[hidden]";

/** Hides the secrets of a text; of a `command`, never what runs. */
export type Mask = (text: string, as?: "command") => string;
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
    "\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]*)?",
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
  "(?:password|passwd|passphrase|(?<![A-Za-z])(?:pass|pwd)|secret|token|credential|cookie|(?:api|access|private|auth|signing|encryption)[-_]?key)" +
  "(?!i[sz]|s?[-_]?(?:per|type|count|limit|url|uri|file|path|name|expir|ttl|max|min|id|field|len|policy)(?![a-z]{3}))[A-Za-z0-9_]{0,32}";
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
      `\\bdocker[ \\t]{1,20}login\\b[^;&|\\n]{0,200}?[ \\t]-p(?:${GAP}|=)`,
      "\\bmysql(?:dump|admin)?\\b[^;&|\\n]{0,200}?[ \\t]-p(?=\\S)",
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
      if (line.length < 60 && (first || !KEY_END.test(text))) break;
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
  const line = text.slice(Math.max(text.lastIndexOf("\n", at - 1) + 1, at - 2000), at);
  return line.split(quote).length % 2 === 0;
}

/**
 * The value that starts at `at`, without its quotes. It ends where a command
 * would start (`$(cmd)`, a backtick, an operator): the operator must see what
 * runs. Nothing for another variable, or a call in a program's text.
 */
function valueAt(text: string, at: number, shell: boolean): Value {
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
  if (text[at] === "$" || (text[at] === "{" && !shell)) return nothing(at);
  let end = at;
  while (end < text.length && !/[\s"'`;&|<>()]/.test(text[end] as string)) {
    if (text[end] === "$" && text[end + 1] === "(") break;
    end++;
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

/** What is left of `spans` without `cuts`, both `joined`. */
function without(spans: Span[], cuts: Span[]): Span[] {
  const out: Span[] = [];
  let first = 0;
  for (const [start, to] of spans) {
    let from = start;
    while (first < cuts.length && (cuts[first] as Span)[1] <= from) first++;
    for (let i = first; i < cuts.length && (cuts[i] as Span)[0] < to; i++) {
      const [cut, past] = cuts[i] as Span;
      if (cut > from) out.push([from, cut]);
      from = Math.max(from, past);
    }
    if (from < to) out.push([from, to]);
  }
  return out;
}

/** The one of them that `at` is in: past its start and before its end. */
function around(spans: Span[], at: number): Span | undefined {
  let [low, high] = [0, spans.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((spans[middle] as Span)[0] < at) low = middle + 1;
    else high = middle;
  }
  const last = spans[low - 1];
  return last && at < last[1] ? last : undefined;
}

/** What a part of a text looks like when it is a secret and no word, program, flag or path. */
const looksSecret = (part: string) =>
  (/^[^-/{.][^/{.]{7,}$/.test(part) &&
    /\d/.test(part) &&
    /[A-Z]/.test(part) &&
    /[a-z]/.test(part)) ||
  /^[A-Za-z0-9+=_]{24,}$/.test(part);

/**
 * What may be hidden of a span that could be read as commands, whatever it was
 * told to be: all of one word. Of more than one, those that look like a secret
 * and, unless in a command, the first: no space and no operator is hidden.
 */
function* wordsOf(text: string, [from, to]: Span, shell: boolean): Generator<Span> {
  const parts = [...text.slice(from, to).matchAll(/(?:[^\s;&|<>()`$]|\$(?!\())+/g)];
  for (const [i, { index, 0: part }] of parts.entries())
    if (part.length === to - from || (!shell && i === 0) || looksSecret(part))
      yield [from + index, from + index + part.length];
}

/** Whether a quoted text is a JSON: a shell that was given it would read its strings as they are. */
function isJson(text: string): boolean {
  if (!/^'\s*[{[]/.test(text) || text.includes("$(") || text.includes("`")) return false;
  try {
    JSON.parse(text.slice(1, -1));
    return true;
  } catch {
    return false;
  }
}

/** Where secrets are in a text, by their look and by what comes before them. */
function secretsOf(text: string, shell?: ShellReading): Span[] {
  const found: Span[] = [];
  /** Those told as whole words of a command: what runs inside one is taken out whole. */
  const words: Span[] = [];
  const quoted = shell && joined(shell.quoted);
  const apart = shell && joined([...shell.quoted, ...shell.nested, ...shell.bodies]);
  const jsons = new Map<number, boolean>();
  /** Whether what is at `at` is sure to be no command, so that all of it may be hidden. */
  const surely = (at: number): boolean => {
    if (!shell?.plain || !quoted) return !shell;
    const quote = around(quoted, at);
    if (!quote) return true;
    const known = jsons.get(quote[0]) ?? isJson(text.slice(...quote));
    jsons.set(quote[0], known);
    return known;
  };
  for (const m of text.matchAll(KNOWN)) found.push([m.index, m.index + m[0].length]);
  found.push(...linesOfKeys(text));
  for (const span of passwordsInAddresses(text))
    if (!PLAIN.test(text.slice(...span))) found.push(...wordsOf(text, span, shell !== undefined));
  for (const part of PARTS)
    for (const { index, 1: before = "", 2: held = "" } of text.matchAll(part)) {
      if (PLAIN.test(held)) continue;
      const at = index + before.length;
      // Where the flag is, not the quotes of its own value.
      if (shell && surely(index + 1)) {
        const to = shell.wordEnd(index + before.search(/\S*$/));
        words.push([at, Math.max(at, /["']/.test(text[to - 1] ?? "") ? to - 1 : to)]);
      } else found.push(...wordsOf(text, [at, at + held.length], shell !== undefined));
    }
  for (const before of BEFORE_VALUE) {
    before.lastIndex = 0;
    for (let m = before.exec(text); m; m = before.exec(text)) {
      const at = before.lastIndex;
      // `TOKEN= run`: a shell gives it nothing, and runs what follows.
      if (shell && /[^ \t]=[ \t]+$/.test(m[0])) continue;
      let { from, to, end } = valueAt(text, at, shell !== undefined);
      const held = text.slice(from, to);
      const secret = !PLAIN.test(held) && !(/^pwd$/i.test(m[1] ?? "") && /^[~/]/.test(held));
      // All of its word, whatever quotes and signs it is made of.
      const last = shell && secret && apart && !around(apart, at) ? shell.wordEnd(at) : end;
      const list = last > end && /[^,}\]]/.test(text.slice(end, last)) ? words : found;
      if (list === words) [from, to, end] = [at, last, last];
      if (secret)
        list.push(...(surely(at) ? [[from, to] as Span] : wordsOf(text, [from, to], true)));
      before.lastIndex = Math.max(at, end);
    }
  }
  return shell ? [...found, ...without(joined(words), joined(shell.nested))] : found;
}

/**
 * Text with the secrets in it hidden, for what leaves the computer: those
 * given, those told by their look, and the values of names that say so. It
 * cannot know every secret; it hides a word too many before one too few.
 *
 * Of a `command`, it never hides what runs: a program, an operator or a command
 * inside it, as a shell reads it. Where that reading cannot be relied on, or a
 * text in it may be run, it hides no more than one word at once.
 */
export function maskSecrets(
  text: string,
  { known = [], as }: { known?: Iterable<string>; as?: "command" | undefined } = {},
): string {
  const given: Span[] = [];
  for (const secret of new Set(known))
    if (secret.length >= 6)
      for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + secret.length))
        given.push([at, at + secret.length]);
  const shell = as === "command" ? readShell(text) : undefined;
  const found = shell
    ? without(joined(secretsOf(text, shell)), joined(shell.runs))
    : secretsOf(text);
  let out = "";
  let done = 0;
  for (const [from, to] of joined([...given, ...found])) {
    out += text.slice(done, from) + HIDDEN;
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
