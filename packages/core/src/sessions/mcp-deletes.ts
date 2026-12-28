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

/** Whether an argument of this name says which of its things a tool is to do. */
function saysWhich(key: string[]): boolean {
  const rest = OF_IT.test(key.at(-1) ?? "") ? key.slice(0, -1) : key;
  return rest.length ? WHICH.test(rest.at(-1) ?? "") : key.length > 0;
}
/** One word or path that names an operation, not a sentence that only has the word. */
const ONE_NAME = /^[\w.:/-]{1,128}$/;

/** Whether what a call was given says plainly that it deletes. */
function toldSo(args: unknown): boolean {
  // No recursion: how deep it goes is the caller's to say.
  const left: [key: string, value: unknown][] = [["", args]];
  for (let next = left.pop(); next; next = left.pop()) {
    const [key, value] = next;
    if (typeof value === "string") {
      const name = wordsOf(key);
      if (ONE_NAME.test(value) && saysWhich(name) && namedSo(value)) return true;
      if (name.some((word) => TEXT.test(word)) && states(value)) return true;
    } else if (Array.isArray(value)) for (const one of value) left.push([key, one]);
    else if (typeof value === "object" && value !== null)
      for (const entry of Object.entries(value)) left.push(entry);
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
