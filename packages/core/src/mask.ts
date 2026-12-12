/** What stands for a secret in text that leaves the computer. */
export const HIDDEN = "[hidden]";

/** A line's end, in a file, in a diff or written out in a JSON. */
const BREAK = "(?:\\r?\\n|\\\\r|\\\\n)+[-+ ]?";
/** Keys and tokens told by their own look, wherever they are. */
const KNOWN = new RegExp(
  [
    // Its lines and no other: a command among them stays to be read.
    `-----BEGIN [A-Z ]*PRIVATE KEY-----(?:${BREAK}[A-Za-z0-9+/=]{16,})*(?:${BREAK}[A-Za-z0-9+/=]{0,64}(?:${BREAK})?-----END [A-Z ]*PRIVATE KEY-----)?`,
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
/**
 * A value as a shell, a JSON or an env file writes it. One that runs a command
 * (`$(cmd)`, a backtick) or is another variable's is left to be read: the
 * operator must see what runs.
 */
const VALUE =
  "(?:\"(?:[^\"\\\\$`\\n]|\\\\[^\\n]|\\$(?!\\())*(?:\"|$)|'[^'\\n]*(?:'|$)|[^\\s\"'$`;&|<>(){},]+(?![\\w.(]))";
const NAMED = new RegExp(`(${NAME})(["']?\\s{0,20}[=:]\\s{0,20})(${VALUE})`, "gim");
const FLAG = new RegExp(
  `(?<=(?:^|[\\s"'])--?[A-Za-z0-9-]{0,40})(${NAME})(\\s{1,20})(?!-)(${VALUE})`,
  "gim",
);
/** `Authorization: Bearer x`, `Basic x`, alone or in a header flag. */
const BEARER = /\b(bearer|basic|token)(\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
/** `https://user:password@host`; a user alone is no secret. */
const IN_URL = /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@"'$`]*:)([^\s/@"'$`]+)(@)/gi;
/** Those of a few programs whose flags say nothing by their name. */
const SHORT = new RegExp(
  `(\\bsshpass\\s+-p\\s*|\\bdocker\\s+login\\b[^;&|\\n]{0,200}?\\s-p[\\s=]+|--from-literal[\\s=]+[\\w.-]{1,80}=)(${VALUE})`,
  "g",
);
/** `curl -u user:password`. */
const USER = /(\s(?:-u|--user)[\s=]+["']?[^\s:"'$`]+:)([^\s"'$`]+)/g;

const quoted = (value: string) => {
  const quote = /^["']/.exec(value)?.[0] ?? "";
  return `${quote}${HIDDEN}${quote && value.length > 1 && value.endsWith(quote) ? quote : ""}`;
};
/** What stands where a secret would and is none: a plain word of settings, or another variable. */
const PLAIN =
  /^["']?(?:|true|false|null|undefined|none|yes|no|on|off|required|\d{1,4}|\$\w+|\$\{\w+\})["']?$/i;
const value = (name: string, between: string, held: string) =>
  PLAIN.test(held) || held.includes(HIDDEN) || (/^pwd$/i.test(name) && /^["']?[~/]/.test(held))
    ? `${name}${between}${held}`
    : `${name}${between}${quoted(held)}`;

/**
 * Text with the secrets in it hidden, for what leaves the computer: those
 * given, those told by their look, and the values of names that say so. It
 * cannot know every secret; it hides a word too many before one too few.
 */
export function maskSecrets(text: string, known: Iterable<string> = []): string {
  let out = text;
  // The longest first, so no part of one is left when another holds it.
  const given = [...new Set(known)].filter((s) => s.length >= 6);
  for (const secret of given.sort((a, b) => b.length - a.length))
    out = out.replaceAll(secret, HIDDEN);
  return out
    .replace(KNOWN, HIDDEN)
    .replace(IN_URL, `$1${HIDDEN}$3`)
    .replace(BEARER, `$1$2${HIDDEN}`)
    .replace(USER, `$1${HIDDEN}`)
    .replace(SHORT, (_, before, held) => `${before}${quoted(held)}`)
    .replace(NAMED, (_, name, between, held) => value(name, between, held))
    .replace(FLAG, (_, name, between, held) => value(name, between, held));
}

const ENDS_IN_NAME = new RegExp(`${NAME}$`, "i");
/** Whether a field or a variable of this name holds a secret. */
export const namesSecret = (name: string): boolean => ENDS_IN_NAME.test(name);

/** The secrets an environment holds, by the names of its variables. */
export const secretsIn = (env: Record<string, string | undefined>): string[] =>
  Object.entries(env).flatMap(([name, held]) =>
    held && held.length >= 8 && !held.startsWith("/") && namesSecret(name) ? [held] : [],
  );
