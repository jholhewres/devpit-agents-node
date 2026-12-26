import { HIDDEN, INVOICE, maskTold, namesSecret, suspect } from "./mask.ts";

/** A name and its value with Markdown's marks between them: `**Password:** x`, `` token: `x` ``. */
const MARKED =
  /(?<![A-Za-z0-9.-])([A-Za-z][\w.-]{0,63}(?: (?:d[aeo]s? )?[A-Za-zÀ-ÿ][\wÀ-ÿ-]{0,31})?)((?:\*\*|__|[`"' ]){0,4}[:=](?:\*\*|__|[`"'* \t]){0,6})([^\s`|"']{3,})/g;
/** A list's item that has its name in one field and its value in the next. */
const PAIR =
  /("(?:key|name)"\s{0,40}:\s{0,40}"([^"\\]{1,128})"\s{0,40},\s{0,40}"value"\s{0,40}:\s{0,40}")((?:[^"\\]|\\.)+)"/gi;
/** The line under a Markdown table's first one. */
const isRule = (line = "") => line.includes("-") && /^[\s|:-]+$/.test(line);

/** `API key`, `**password**`, `password (prod)`. */
const named = (name: string) =>
  name.length <= 128 &&
  namesSecret(
    name
      .replace(/\([^()]*\)/g, "")
      .replace(/^[\s"'`*]+|[\s"'`*]+$/g, "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .replace(/[\s"'`*-]+/g, "_"),
  );
const hide = (cell: string) => cell.replace(/\S(?:[\s\S]*\S)?/, HIDDEN);

/** Hides the columns of a CSV whose first line names a secret. */
function maskCsv(text: string): string {
  const [first = ""] = text.split("\n", 1);
  const sign = [",", ";", "\t"].find((s) => first.includes(s)) ?? ",";
  const secret = new Set<number>();
  let [row, column] = [-1, 0];
  // A cell in quotes may hold the sign and go on in the next line.
  const cells = new RegExp(`(${sign}|\n)("(?:[^"]|"")*"[^${sign}\n]*|[^${sign}\n]*)`, "g");
  // The first line begins as the others do: an empty first cell is still one.
  const told = `\n${text}`.replace(cells, (all, before: string, cell: string) => {
    if (before === "\n") [row, column] = [row + 1, 0];
    else column++;
    if (row === 0 && named(cell)) secret.add(column);
    return row > 0 && secret.has(column) ? before + hide(cell) : all;
  });
  return told.slice(1);
}

/** Hides, in a Markdown table, the columns named as a secret and in one of two columns the cell after such a name. */
function maskTables(text: string): string {
  const lines = text.split("\n");
  let secret: Set<number> | undefined;
  return lines
    .map((line, i) => {
      if (!line.includes("|")) secret = undefined;
      if (!line.includes("|") || isRule(line)) return line;
      const cells = line.split(/(?<!\\)\|/);
      if (isRule(lines[i + 1])) {
        secret = new Set(cells.flatMap((cell, at) => (named(cell) ? [at] : [])));
        return line;
      }
      const columns = secret;
      if (!columns) return line;
      const pair = cells.filter((cell) => cell.trim()).length === 2;
      const after = (at: number) => pair && named(cells[at - 1] ?? "");
      return cells.map((cell, at) => (columns.has(at) || after(at) ? hide(cell) : cell)).join("|");
    })
    .join("\n");
}

/**
 * Hides what looks like a secret in a file's text, also as a person writes one down in a
 * document: in bold, in a table, in a list of names and values. It cannot know every secret.
 */
export function maskText(text: string, csv = false): string {
  // An accent apart from its letter would part a name in two.
  const marked = text
    .normalize("NFC")
    .replace(MARKED, (all, name: string, between: string, value: string) => {
      if (!named(name) || INVOICE.test(value)) return all;
      const marked = /[*_`"']/.test(name.slice(-2) + between);
      // Of a line with no mark, `maskTold` judges a name of one word. One of several may be a sentence.
      const hidden = marked
        ? maskTold(`password: ${value}`).includes(HIDDEN)
        : name.includes(" ") && suspect(value);
      return hidden ? name + between + HIDDEN : all;
    })
    .replace(PAIR, (all, before: string, name: string) =>
      named(name) ? `${before}${HIDDEN}"` : all,
    );
  return maskTold(csv ? maskCsv(marked) : maskTables(marked));
}
