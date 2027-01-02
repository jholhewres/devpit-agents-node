/** Less than this may be any word. */
const SHORTEST = 12;
/** A name before a key: `Bearer`, `Token`, `ApiKey-v1`. */
const SCHEME = /^([A-Za-z][\w.-]{0,40})\s+(\S[\s\S]*)$/;

/** Whether a value cannot be taken for a word, a number or a path of an ordinary text. */
export const tellable = (value: string): boolean =>
  value.length >= SHORTEST &&
  !/^[/~]|^[A-Za-z]:[\\/]|^https?:/.test(value) &&
  (value.length >= 32 || (/\d/.test(value) && /[A-Za-z]/.test(value)));

/**
 * A value as it was given, and each part of it that opens the same by itself: what follows its
 * scheme, the pair a `Basic` one holds and that pair's password, and what it has between signs.
 */
export function partsOf(value: string): string[] {
  const all = new Set([value]);
  const whole = value.trim();
  const [, scheme = "", rest] = SCHEME.exec(whole) ?? [];
  if (rest) all.add(rest);
  const pairs = [rest ?? whole];
  if (rest && /^basic$/i.test(scheme)) {
    const pair = Buffer.from(rest, "base64").toString();
    if (pair.includes(":")) {
      const password = pair.slice(pair.indexOf(":") + 1);
      all.add(pair);
      if (password.length >= 4) all.add(password);
      pairs.push(pair);
    }
  }
  for (const pair of pairs) {
    for (const part of pair.split(/[\s,;:="']+/))
      if (tellable(part) || /^(?=.*\d)(?=.*[A-Za-z]).{8,}$/.test(part)) all.add(part);
    // `Token token="…"`, `session=…`: what a name has is the key, whatever it looks like.
    for (const [, held = ""] of pair.matchAll(/=\s*["']?([^\s"',;]{8,})/g)) all.add(held);
  }
  all.delete("");
  return [...all];
}
