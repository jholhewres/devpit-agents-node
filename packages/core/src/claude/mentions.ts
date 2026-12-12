/**
 * Claude Code attaches the file an `@path` in a message names, wherever it is
 * on this computer, with no tool call and no permission asked. What the node
 * hands it comes from the cloud, from agents and from outside, so none of its
 * `@`s may name a file: each is escaped, but for one after a character measured
 * never to begin a mention (2.1.346), so that an address, `@scope/name` in
 * quotes and most code stay as they are. An invisible character would not do:
 * the interactive CLI takes those out of a prompt before it reads it.
 */
export function withoutMentions(text: string): string {
  return text.replace(/(?<![A-Za-z0-9._%+\-(<>[|,:*'"`\\])@/g, "\\@");
}
