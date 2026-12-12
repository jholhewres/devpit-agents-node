import { readShell, type ShellReading, type Span } from "./shell.ts";

/** What stands for a secret in text that leaves the computer. */
export const HIDDEN = "[hidden]";

/** Hides the secrets of a text; of a `command`, never what runs. */
export type Mask = (text: string, as?: "command") => string;
/** With no secret given, those told by their look and their names. */
export const maskTold: Mask = (text, as) => maskSecrets(text, { as });

/** A line's end, in a file, in a diff or written out in a JSON. */
const BREAK = "(?:\\r?\\n|\\\\r|\\\\n)+[-+ ]?";
/** Keys and tokens told by their own look, wherever they are. */
const KNOWN = new RegExp(
  [
    // With the lines that are as wide as a key's, and the last one: no other line is taken for one.
    `-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:${BREAK}[A-Za-z0-9+/=]{60,76}(?![A-Za-z0-9+/=]))+(?:${BREAK}[A-Za-z0-9+/=]{0,76}(?:${BREAK})?-----END [A-Z ]*PRIVATE KEY-----)?)?`,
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
    "(?<![\\w/.-])(?=[A-Za-z0-9_-]{0,200}[a-z])(?=[A-Za-z0-9_-]{0,200}[A-Z])(?=(?:[A-Za-z_-]{0,200}[0-9]){4})[A-Za-z0-9_-]{40,}(?![\\w/.-])",
  ].join("|"),
  "gm",
);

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

/** A password as a part of a word: another variable is none. */
const PASSWORD = "(?!\\$[\\w{(])(?:[^\\s/@\"'$`]|\\$(?!\\())+";
/** The same in a text that no shell reads: what comes after an operator could be a command. */
const IN_TEXT = "(?!\\$[\\w{(])(?:[^\\s/@\"'$`;&|<>(){}\\\\]|\\$(?!\\())+";
const inParts = (password: string) => [
  // `https://user:password@host`; a user alone is no secret.
  new RegExp(
    `(\\b[a-z][a-z0-9+.-]{0,20}://[^\\s/:@"'$\`]{0,200}:)(${password})(?=[^\\s/@"'\`]*@)`,
    "gi",
  ),
  // `curl -u user:password`.
  new RegExp(
    `((?:\\s(?:-u|--user)(?:${GAP}|=)|\\bcurl\\b[^;&|\\n]{0,400}?\\s-u)["']?[^\\s:="'$\`@/]{1,200}:)(${password})`,
    "g",
  ),
  // `Authorization: Bearer x`, or any scheme; a scheme alone when what follows looks like a key.
  new RegExp(
    `(\\bauthorization(?:${QUOTE})?[ \\t]{0,4}[:=][ \\t]{0,4}(?:${QUOTE})?(?:[a-z]{1,20}[ \\t]{1,4})?)([a-z0-9._~+/=-]{8,})`,
    "gi",
  ),
  /(\b(?:bearer[ \t]{1,20}|(?:basic|token)[ \t]{1,20}(?=[a-z._~+/=-]{0,100}\d|[a-z._~+/=-]{24})))([a-z0-9._~+/=-]{8,})/gi,
];
const PARTS = { command: inParts(PASSWORD), text: inParts(IN_TEXT) };

/** What stands where a secret would and is none: a plain word of settings, another variable, a path. */
const PLAIN =
  /^(?:|true|false|null|undefined|none|yes|no|on|off|required|\d{1,4}|\$\w+|\$\{\w+\}|(?:\.{1,2}|~)\/.*|(?:\/[a-z][a-z0-9_.-]*){2,}\/?)$/i;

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

/** Whether `at` is past the start of one of them and before its end. */
function inside(spans: Span[], at: number): boolean {
  let [low, high] = [0, spans.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((spans[middle] as Span)[0] < at) low = middle + 1;
    else high = middle;
  }
  const last = spans[low - 1];
  return last !== undefined && at < last[1];
}

/** Where secrets are in a text, by their look and by what comes before them. */
function secretsOf(text: string, shell?: ShellReading): Span[] {
  const found: Span[] = [];
  /** Those told as whole words of a command: what runs inside one is taken out whole. */
  const words: Span[] = [];
  for (const m of text.matchAll(KNOWN)) found.push([m.index, m.index + m[0].length]);
  for (const part of shell ? PARTS.command : PARTS.text)
    for (const { index, 1: before = "", 2: held = "" } of text.matchAll(part))
      if (!PLAIN.test(held))
        found.push([index + before.length, index + before.length + held.length]);
  const apart = shell && joined([...shell.quoted, ...shell.inputs, ...shell.nested]);
  for (const before of BEFORE_VALUE) {
    before.lastIndex = 0;
    for (let m = before.exec(text); m; m = before.exec(text)) {
      const at = before.lastIndex;
      let { from, to, end } = valueAt(text, at, shell !== undefined);
      const held = text.slice(from, to);
      const secret = !PLAIN.test(held) && !(/^pwd$/i.test(m[1] ?? "") && /^[~/]/.test(held));
      // All of its word, whatever quotes and signs it is made of.
      const last = shell && secret && apart && !inside(apart, at) ? shell.wordEnd(at) : end;
      if (last > end && /[^,}\]]/.test(text.slice(end, last))) {
        [from, to, end] = [at, last, last];
        words.push([from, to]);
      } else if (secret) found.push([from, to]);
      before.lastIndex = Math.max(at, end);
    }
  }
  if (!shell) return found;
  return [...found, ...without(joined(words), joined(shell.nested))];
}

/**
 * Text with the secrets in it hidden, for what leaves the computer: those
 * given, those told by their look, and the values of names that say so. It
 * cannot know every secret; it hides a word too many before one too few.
 *
 * A `command` is read as a shell reads it: a program, an operator or a command
 * inside it is never hidden, whatever it looks like or comes after.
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
  let found: Span[];
  if (as === "command") {
    const shell = readShell(text);
    // What a command writes to a file or gives to a program is a text like any other.
    const inputs = joined(shell.inputs);
    found = without(joined(secretsOf(text, shell)), inputs);
    for (const [from, to] of inputs)
      for (const [a, b] of secretsOf(text.slice(from, to))) found.push([from + a, from + b]);
    found = without(joined(found), joined(shell.runs));
  } else found = secretsOf(text);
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
