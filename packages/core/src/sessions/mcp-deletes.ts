import { LOOKS, wordsOf } from "@devpit/protocol/tool-words";
import type { ToolHint } from "./mcp-reads.ts";

// As in `mcp-reads.ts`: a hook loads this before a tool call, so no zod here.

const words = (text: string) => new Set(text.split(/\s+/));
/** What a tool that deletes is called by, in English and in Portuguese. */
const DELETES = words(
  `delete deletes del remove removes destroy destroys destructive erase purge wipe expunge unlink uninstall
  forget truncate shred rmdir prune
  apagar apaga deletar deleta excluir exclui remover eliminar elimina descartar esvaziar`,
);
/** The same, unless they come after a verb that reads: `list_trash` empties none. */
const MAY_DELETE = words("trash drop clear empty discard flush limpar lixeira");
/** Run together with what it deletes, as in `deletefile`; `deleted` is a state. */
const GLUED = /^(?:delete|remove|destroy|purge|erase)(?!d$|s$|r$)[a-z]{2,}$/;

/** Whether a tool's name, given without its server, says that it deletes. */
function namedSo(tool: string): boolean {
  const all = wordsOf(tool);
  const looks = LOOKS.test(all[0] ?? "");
  return all.some(
    (word) => DELETES.has(word) || GLUED.test(word) || (!looks && MAY_DELETE.has(word)),
  );
}

/** Arguments by which a tool that does many things is told which. */
const WHICH =
  /^(?:action|actions|command|cmd|function|kind|method|mode|mutation|name|op|operation|operation_?name|operations|request|task|tool|tool_?name|tool_?slug|type|verb)$/i;
/** Those that hold a text of a language, where a delete is a statement. */
const TEXT = /^(?:body|graphql|mutation|q|query|sql|statement|statements)$/i;
/** Where a statement begins, so that a sentence about deleting is none. No part looks back: long texts stay cheap. */
const STATEMENT =
  /(?:^|[;()/]|\b(?:analyze|as|begin|do|then)\b)[ \t]*(?:delete\s+from\b|truncate\s+(?:table\s+)?["`[\w]|drop\s+(?:table|database|schema|view|index|collection|column|user|role)\b)/im;
const MUTATION = /\bmutation\b/i;
const FIELD = /\b(?:delete|remove|destroy|purge)[A-Za-z_]*\s*[({]/i;
const states = (text: string) => STATEMENT.test(text) || (MUTATION.test(text) && FIELD.test(text));
/** One word or path that names an operation, not a sentence that only has the word. */
const ONE_NAME = /^[\w.:/-]{1,128}$/;

/** Whether what a call was given says plainly that it deletes. */
function toldSo(args: unknown): boolean {
  // No recursion: how deep it goes is the caller's to say.
  const left: [key: string, value: unknown][] = [["", args]];
  for (let next = left.pop(); next; next = left.pop()) {
    const [key, value] = next;
    if (typeof value === "string") {
      if (WHICH.test(key) && ONE_NAME.test(value) && namedSo(value)) return true;
      if (TEXT.test(key) && states(value)) return true;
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
