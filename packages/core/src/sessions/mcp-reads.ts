import { readFileSync } from "node:fs";

// The guard runs before every tool call: no zod and no protocol here.

/** A tool of another MCP server, by the whole name Claude Code calls it. */
const NAME = /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,128}$/;
/** What a tool that changes something is called by, whatever its server says of it. */
const CHANGES = new Set(
  `accept activate add answer append apply approve archive assign attach authenticate authorize
  book buy call cancel change charge checkout clear click clone close comment commit complete
  configure connect convert copy create deactivate decline delete deploy destroy disable disconnect
  dismiss drag drop duplicate edit enable erase eval evaluate exec execute fill finish forget
  generate grant handoff import insert install invite invoke issue join kill launch leave link lock
  login logout mark merge message modify mount move mute navigate open pause pay pin place play post
  press propose publish purchase purge push put react refund register reject release remove rename
  reopen replace reply reset resolve restart restore resume retry revoke run save schedule sell send
  set share sign spawn start stop store submit subscribe swap switch sync tap terminate toggle
  transfer transition trigger type unarchive unlink unlock unpin unsubscribe update upgrade upload
  upsert write`.split(/\s+/),
);

/** Of those, the ones that also name a thing: `get_issue` changes none. */
const THINGS = new Set(
  "answer book charge comment commit import issue link merge message order place post purchase push reply release run share store submit transfer trigger type".split(
    " ",
  ),
);
const LOOKS = /^(?:count|describe|fetch|find|get|list|lookup|query|read|search|show|view)$/;

const wordsOf = (tool: string) =>
  tool
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, (_, end, next, last) =>
      last ? `${last}_` : `${end}_${next}`,
    )
    .toLowerCase()
    .split(/[^a-z]+/);

/** Why a tool may not run unasked, if it may not. */
export function refusedRead(name: string): "name" | "changes" | undefined {
  if (!NAME.test(name)) return "name";
  const tool = name.slice(name.indexOf("__", 5) + 2);
  const words = wordsOf(tool).filter(Boolean);
  // `find_and_run` does both.
  const looks = LOOKS.test(words[0] ?? "") && !words.includes("and");
  return words.some((word) => CHANGES.has(word) && !(looks && THINGS.has(word)))
    ? "changes"
    : undefined;
}

/** Whether a person let this very tool run unasked: the whole name, and one that changes nothing. */
export const mayReadUnasked = (tool: string, allowed: readonly string[] = []): boolean =>
  allowed.includes(tool) && refusedRead(tool) === undefined;

/** The tools let run unasked, as the file says now; none when it cannot be read. */
export function unaskedTools(path: string): string[] {
  try {
    const { tools } = JSON.parse(readFileSync(path, "utf8")) as { tools?: unknown };
    return Array.isArray(tools) ? tools.filter((one) => typeof one === "string") : [];
  } catch {
    return [];
  }
}

/** A server's name as Claude Code puts it in those of its tools. */
export const inToolName = (server: string) => server.replace(/[^A-Za-z0-9_-]/g, "_");
