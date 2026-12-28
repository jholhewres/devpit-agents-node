import { LOOKS, wordsOf } from "@devpit/protocol/tool-words";
import type { ToolHint } from "./mcp-reads.ts";

// As in `mcp-reads.ts`: a hook loads this before a tool call, so no zod here.

const words = (text: string) => new Set(text.split(/\s+/));
/** What a tool that deletes is called by, in English and in Portuguese. */
const DELETES = words(
  `delete deletes del remove removes destroy destroys destructive erase purge wipe expunge unlink uninstall rm
  forget truncate shred rmdir prune
  apagar apaga deletar deleta excluir exclui remover eliminar elimina descartar esvaziar`,
);
/** The same, unless they come after a verb that reads: `list_trash` empties none. */
const MAY_DELETE = words("trash drop clear empty discard flush limpar lixeira");
/** Run together with what it deletes, as in `deletefile`; `deleted` is a state. */
const GLUED =
  /^(?:(?:delete|remove|destroy|purge|erase)(?!d$|s$|r$)[a-z]{2,}|(?!un)[a-z]{2,}(?:delete|remove|destroy|purge))$/;

/** Whether a tool's name, given without its server, says that it deletes. */
function namedSo(tool: string): boolean {
  const all = wordsOf(tool);
  // `get_and_clear` does both.
  const looks = LOOKS.test(all[0] ?? "") && !all.some((word) => /^(?:and|or|then)$/.test(word));
  return all.some(
    (word) => DELETES.has(word) || GLUED.test(word) || (!looks && MAY_DELETE.has(word)),
  );
}

/** Arguments by which a tool that does many things is told which: `op`, `http_method`, `actionType`. */
const WHICH =
  /^(?:action|command|cmd|function|method|mode|mutation|op|operation|request|task|tool|verb)s?$/;
/** What such an argument's name may end in, or be on its own. */
const OF_IT = /^(?:kind|name|slug|type)s?$/;
/** Those that hold a text of a language, where a delete is a statement. */
const TEXT = /^(?:body|command|cmd|graphql|mutation|q|query|queries|script|sql|statement)s?$/;
/** Where a statement begins, so that a sentence about deleting is none. No part looks back: long texts stay cheap. */
const STATEMENT = new RegExp(
  `(?:^|[;()/]|\\b(?:analyze|as|begin|do|then)\\b)[ \\t]*(?:${[
    // One table, or those of a join by their short names.
    "delete\\s+(?:[\\w.]{1,64}\\s+)?from\\b",
    'truncate\\s+(?:table\\s+)?["`[\\w]',
    "drop\\s+(?:(?:external|foreign|materialized|temp|temporary)\\s+)?(?:collection|column|database|extension|function|index|keyspace|partition|policy|procedure|role|schema|sequence|table|tablespace|trigger|type|user|view)\\b",
    "alter\\s+table\\b[^;]{0,200}\\bdrop\\b",
  ].join("|")})`,
  "im",
);
const states = (text: string) =>
  STATEMENT.test(text) ||
  // Of a GraphQL mutation, the fields it calls: `issueDelete(id: 1) {`.
  (/\bmutation\b/i.test(text) && (text.match(/\b\w+(?=\s*[({])/g) ?? []).some(namedSo));

/** Of a language only: in a text for people, `delete files where possible` is a sentence. */
const SHORT = /(?:^|;)\s{0,64}delete\s{1,64}[\w.]{1,64}\s{1,64}where\b/i;
const QUERY = /^(?:q|query|queries|sql|statement)s?$/;

/** Whether an argument of this name says which of its things a tool is to do. */
function saysWhich(key: string[]): boolean {
  const rest = OF_IT.test(key.at(-1) ?? "") ? key.slice(0, -1) : key;
  return rest.length ? WHICH.test(rest.at(-1) ?? "") : key.length > 0;
}
/** One word or path that names an operation, not a sentence that only has the word. */
const ONE_NAME = /^[\w.:/-]{1,128}$/;
/** What a command line starts with: `rm -rf build`, `delete pod web`. */
const FIRST = /^\s{0,16}(\w{1,32})\s/;

/** What the name of an argument says of the texts in it; worked out once for all of a list. */
type Told = { which: boolean; line: boolean; text: boolean; query: boolean };
function toldBy(name: string): Told {
  const key = wordsOf(name);
  return {
    which: saysWhich(key),
    line: /^(?:command|cmd)$/.test(key.at(-1) ?? ""),
    text: key.some((word) => TEXT.test(word)),
    query: key.some((word) => QUERY.test(word)),
  };
}

/** Whether what a call was given says plainly that it deletes. */
function toldSo(args: unknown): boolean {
  // No recursion: how deep it goes is the caller's to say.
  const left: [told: Told, value: unknown][] = [[toldBy(""), args]];
  for (let next = left.pop(); next; next = left.pop()) {
    const [told, value] = next;
    if (typeof value === "string") {
      if (told.which && ONE_NAME.test(value) && namedSo(value)) return true;
      if (told.line && DELETES.has(FIRST.exec(value)?.[1]?.toLowerCase() ?? "")) return true;
      if (told.text && states(value)) return true;
      if (told.query && SHORT.test(value)) return true;
    } else if (Array.isArray(value)) for (const one of value) left.push([told, one]);
    else if (typeof value === "object" && value !== null)
      for (const [key, one] of Object.entries(value)) {
        // `delete: true`, and not `deleted` nor `removeDuplicates`.
        if (one === true && DELETES.has(key.toLowerCase())) return true;
        if (typeof one === "string" || typeof one === "object") left.push([toldBy(key), one]);
      }
  }
  return false;
}

/**
 * Whether a call of a server of the CLI's own deletes: its name says so, its server does, or
 * what it is given. A server that says a tool only reads does not make one named so a read, and
 * one that says nothing is not taken for a delete. A tool that hides what it does is not found.
 */
export const deletes = (tool: string, args: unknown, says?: ToolHint): boolean =>
  says?.destructive === true || namedSo(tool) || toldSo(args);
