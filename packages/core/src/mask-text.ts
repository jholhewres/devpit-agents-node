import { HIDDEN, maskTold, namesSecret } from "./mask.ts";

/** A name and its value with Markdown's marks between them: `**Password:** x`, `` token: `x` ``. */
const MARKED =
  /(?<![A-Za-z0-9.-])([A-Za-z][\w.-]{0,63}(?: [A-Za-z]\w{0,31})?)((?:\*\*|__|[`"' ]){0,4}[:=](?:\*\*|__|[`"'* \t]){0,6})([^\s`|"']{3,})/g;
/** A list's item that has its name in one field and its value in the next. */
const PAIR =
  /("(?:key|name)"\s{0,40}:\s{0,40}"([^"\\]{1,128})"\s{0,40},\s{0,40}"value"\s{0,40}:\s{0,40}")((?:[^"\\]|\\.)+)"/gi;
/** The line under a Markdown table's first one. */
const isRule = (line = "") => line.includes("-") && /^[\s|:-]+$/.test(line);

const named = (name: string) => namesSecret(name.trim().replace(/[\s"'`*]+/g, "_"));
const hide = (cell: string) => cell.replace(/\S(?:.*\S)?/, HIDDEN);

/** The cells of a line, each with the sign before it, so that they join to the same line. */
const cellsOf = (line: string, sign: string) =>
  sign === "|"
    ? line.split(/(?<!\\)(?=\|)/)
    : (line.match(new RegExp(`(?:^|${sign})(?:"(?:[^"]|"")*"|[^${sign}]*)`, "g")) ?? [line]);
const withoutSign = (cell: string, sign: string) => (cell.startsWith(sign) ? cell.slice(1) : cell);

/** Hides the columns whose first line names a secret, of a CSV or of a text's tables. */
function maskColumns(text: string, csv: boolean): string {
  const lines = text.split("\n");
  let columns: number[] = [];
  let sign = "|";
  const heads = (line: string) =>
    cellsOf(line, sign).flatMap((cell, i) => (named(withoutSign(cell, sign)) ? [i] : []));
  if (csv) {
    const first = lines[0] ?? "";
    sign = [",", ";", "\t"].find((s) => first.includes(s)) ?? ",";
    columns = heads(first);
  }
  return lines
    .map((line, i) => {
      if (!csv) {
        if (!line.includes("|")) columns = [];
        else if (isRule(lines[i + 1])) {
          columns = heads(line);
          return line;
        } else if (isRule(line)) return line;
      } else if (i === 0) return line;
      if (!columns.length) return line;
      return cellsOf(line, sign)
        .map((cell, at) => {
          const own = withoutSign(cell, sign);
          return columns.includes(at) ? cell.slice(0, cell.length - own.length) + hide(own) : cell;
        })
        .join("");
    })
    .join("\n");
}

/**
 * Hides what looks like a secret in a file's text, also as a person writes one down in a
 * document: in bold, in a table, in a list of names and values. It cannot know every secret.
 */
export function maskText(text: string, csv = false): string {
  const marked = text
    .replace(MARKED, (all, name: string, between: string, value: string) =>
      named(name) && maskTold(`password: ${value}`).includes(HIDDEN)
        ? name + between + HIDDEN
        : all,
    )
    .replace(PAIR, (all, before: string, name: string) =>
      named(name) ? `${before}${HIDDEN}"` : all,
    );
  return maskTold(maskColumns(marked, csv));
}
