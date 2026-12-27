import type { StdioCommand } from "@devpit/node-core";

/**
 * A command line as a person types it, taken apart with no shell: quotes and a
 * backslash hold a word together, and nothing in it is filled or run. Words like
 * `NAME=value` before the program are its variables. Undefined when a quote is left open.
 */
export function commandOf(line: string): StdioCommand | undefined {
  const words = wordsOf(line);
  if (!words) return undefined;
  const env: Record<string, string> = {};
  while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? "")) {
    const first = words.shift() ?? "";
    const eq = first.indexOf("=");
    env[first.slice(0, eq)] = first.slice(eq + 1);
  }
  return words.length ? { argv: words, env } : undefined;
}

/** The words of a line, by the same rules. */
export function wordsOf(line: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const at = line[i] ?? "";
    if (at === "\\" && quote !== "'") {
      const next = line[++i];
      if (next === undefined) return undefined;
      word = (word ?? "") + next;
    } else if (quote) {
      if (at === quote) quote = "";
      else word += at;
    } else if (at === "'" || at === '"') {
      quote = at;
      word ??= "";
    } else if (/\s/.test(at)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? "") + at;
  }
  if (quote) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}
