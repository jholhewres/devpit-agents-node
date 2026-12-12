import { isAbsolute, join } from "node:path";
import type { AskAction } from "@devpit/protocol";
import type { ParsedAsk } from "./ask.ts";
import { inside, readsInside, words } from "./guard.ts";

/**
 * A tool call Claude Code asked permission for, as its PermissionRequest hook
 * reported it: the tool, the fields of its input the node reads, and the
 * folder it runs in. Exact, unlike the screen, which a command can draw on.
 */
export type ToolRequest = {
  tool: string;
  input: Record<string, string>;
  cwd: string;
};

/** What a prompt would let happen, and whether an agent may approve it for the operator. */
export type AskReading = { action: AskAction; approvable: boolean };

const BASH = "Bash";
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const READS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);

/** The separator Claude Code draws around a command or a diff. */
const SEPARATOR = /^╌{8,}$/;

const TEST =
  /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|check|lint|typecheck)(?::[\w-]+)?|bun test|pytest|python3? -m pytest|go (?:test|vet)|cargo (?:test|check|clippy)|make (?:test|check|lint))(?: |$)/;
const DEPLOY_NAMES =
  /^(?:kubectl|helm|terraform|pulumi|fly|flyctl|vercel|netlify|wrangler|firebase|serverless|sls|ansible-playbook|eb|cap)$|deploy|release|publish/;
const PRODUCTION_NAMES = /^(?:ssh|scp|sftp|rsync|mosh|telnet|ftp)$/;
const DESTRUCTIVE_NAMES = /^(?:rm|rmdir|shred|truncate|dd|mkfs\S*|chown|sudo|su|doas|pkexec)$/;
const DESTRUCTIVE_GIT =
  /^git (?:reset --hard|clean|checkout --|restore|branch -D|stash (?:drop|clear)|filter-branch|update-ref -d)/;
/** Named anywhere in a command, the worst of these is what it is. */
const ANYWHERE: [RegExp, AskAction["kind"]][] = [
  [/\bgit\s+push\b/, "push"],
  [/\bgh\s+pr\b/, "pr"],
  [
    /\b(?:kubectl|helm|terraform|vercel|netlify|wrangler|flyctl|deploy|publish)\b|\bdocker\s+push\b/,
    "deploy",
  ],
  [/\b(?:ssh|scp|sftp|rsync)\b/, "production"],
  [
    /\b(?:rm|rmdir|shred|dd|mkfs\S*|sudo|su|doas|pkexec)\b|\bgit\s+(?:reset\s+--hard|clean)\b/,
    "destructive",
  ],
];
/** Text the wire carries as a label: no control, format or separator character, bounded. */
function summaryOf(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);
}

/** The kind of a command: a plain one by its name, raised by anything critical it names. */
export function commandKind(command: string): AskAction["kind"] {
  const plain = command.trim();
  const worst = ANYWHERE.find(([re]) => re.test(plain))?.[1];
  const argv = words(plain);
  if (!argv) return worst ?? "other";
  const [name = "", sub = ""] = argv;
  const head = argv.slice(0, 3).join(" ");
  if (name === "git" && sub === "push") return "push";
  if (name === "gh" && sub === "pr") return "pr";
  if (
    DEPLOY_NAMES.test(name) ||
    /^(?:npm|pnpm|yarn|cargo|bun) publish$|^docker (?:push|login)$/.test(`${name} ${sub}`)
  )
    return "deploy";
  if (PRODUCTION_NAMES.test(name)) return "production";
  if (
    DESTRUCTIVE_NAMES.test(name) ||
    DESTRUCTIVE_GIT.test(head) ||
    (name === "chmod" && sub === "-R")
  )
    return "destructive";
  if (worst) return worst;
  if (name === "git" && sub === "commit") return "commit";
  if (TEST.test(argv.join(" "))) return "test";
  return "other";
}

/** Whether every word of a plain command that names a path lies in the folder. */
function argsInside(command: string, cwd: string, folder: string): boolean {
  const argv = words(command.trim());
  if (!argv || !inside(".", cwd, folder)) return false;
  return argv.slice(1).every((a) => {
    if (!a.startsWith("-")) return inside(a, cwd, folder);
    // A flag's value is a path too; one attached without `=` is not read apart.
    return a.includes("=") ? inside(a.slice(a.indexOf("=") + 1), cwd, folder) : !a.includes("/");
  });
}

/**
 * What a permission request would let happen, from Claude Code's own report of
 * the call, and whether an agent may approve it for the operator. An agent may
 * approve only a plain read in the folder: a read-only command other than git
 * (whose repository config can run programs), or a file read. An edit always
 * goes to the operator. Too much in a folder turns an edit into code that runs
 * unasked later (settings, hooks, git config, MCP servers, subagents), and an
 * operator who does not want to be asked sets the level to `default`. Tests
 * and commits run the session's own code and hooks, so they go to the
 * operator too, like every critical action.
 */
export function classifyRequest(request: ToolRequest, folder: string): AskReading {
  const { tool, input, cwd } = request;
  if (tool === BASH) {
    const command = input.command ?? "";
    let kind = commandKind(command);
    if (kind === "other" && readsInside(command, cwd, folder)) kind = "read";
    const inScope = argsInside(command, cwd, folder);
    const program = words(command.trim())?.[0];
    return {
      action: { kind, inScope, summary: summaryOf(command) },
      approvable: kind === "read" && inScope && program !== "git",
    };
  }
  const path = input.file_path ?? input.notebook_path ?? input.path ?? "";
  if (EDITS.has(tool) || READS.has(tool)) {
    const resolved = path && (isAbsolute(path) ? path : join(cwd, path));
    const inScope = resolved !== "" && inside(resolved, cwd, folder);
    const kind = EDITS.has(tool) ? "edit" : "read";
    // A search reaches past its path through its pattern: never cleared here.
    const search = tool === "Glob" || tool === "Grep";
    return {
      action: { kind, inScope, summary: summaryOf(`${tool} ${path}`) },
      approvable: kind === "read" && inScope && !search,
    };
  }
  return { action: { kind: "other", inScope: false, summary: summaryOf(tool) }, approvable: false };
}

/** The lines of a dialog's body between its two separators, or none unless there are exactly two. */
function between(body: string[]): string[] | undefined {
  const seps = body.flatMap((l, i) => (SEPARATOR.test(l) ? [i] : []));
  if (seps.length !== 2) return undefined;
  const [from = 0, to = 0] = seps;
  return body.slice(from + 1, to);
}

/** What Claude Code 2.1.346 draws before each line of a command that takes more than one. */
const MARK = /^│(?: |$)/;
const unmarked = (shown: string[]) => shown.map((l) => l.replace(MARK, ""));
const squashed = (text: string) => text.replace(/\s+/g, "");
const spaced = (text: string) => text.replace(/\s+/g, " ");

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");

/** Whether marked lines are a command's own, none of them broken by the screen. */
function unbroken(drawn: string[], command: string[]): boolean {
  return (
    drawn.length === command.length &&
    drawn.every((l, i) => {
      const [shown, line] = [spaced(l).trimEnd(), spaced(command[i] ?? "").trimEnd()];
      return i === 0 ? shown.trim() === line.trim() : shown === line;
    })
  );
}

/**
 * Whether marked lines are a command's with some broken by the screen, or its
 * end when its top is `cut` off. A break keeps its space, at the start of the
 * next piece, so what the screen broke never reads as two lines of a command,
 * nor two lines as one: in a shell those are different commands.
 */
function broken(drawn: string[], command: string[], cut: boolean): boolean {
  let left = drawn.length;
  for (const line of command.map((l) => spaced(l).trim()).reverse()) {
    if (left === 0) return cut;
    let text = "";
    while (spaced(text).trim() !== line) {
      if (left === 0) return cut && text !== "" && line.endsWith(spaced(text).trim());
      if (spaced(text).trim().length > line.length) return false;
      text = `${drawn[--left]}${text}`;
    }
  }
  return left === 0;
}

/**
 * Whether the dialog on screen shows this request: for a command, exactly its
 * lines between the separators under a "Bash command" header; for a file, its
 * path under the file header. Anything else does not bind, so the prompt reads
 * as `other` and goes to the operator.
 *
 * `partly`: a long command, whose lines the screen broke, or whose top does
 * not fit. What shows of it is this request's, and could be a like one's.
 */
export function renders(ask: ParsedAsk, request: ToolRequest): "exact" | "partly" | undefined {
  const [header = "", ...rest] = ask.body.filter(Boolean);
  if (request.tool === BASH) {
    const command = request.input.command ?? "";
    const end = ask.cut ? ask.body.findIndex((l) => SEPARATOR.test(l)) : 0;
    const shown = ask.cut
      ? ask.body.slice(0, Math.max(0, end))
      : /^Bash command$/i.test(header)
        ? between(ask.body)
        : undefined;
    if (!shown || !command.trim()) return undefined;
    if (shown.length > 1 && shown.every((l) => MARK.test(l))) {
      const drawn = unmarked(shown).filter((l) => l.trim());
      const own = command.split("\n").filter((l) => l.trim());
      if (!ask.cut && unbroken(drawn, own)) return "exact";
      return drawn.length && broken(drawn, own, ask.cut) ? "partly" : undefined;
    }
    return !ask.cut && lines(shown.join("\n")) === lines(command) ? "exact" : undefined;
  }
  if (EDITS.has(request.tool)) {
    const path = request.input.file_path ?? request.input.notebook_path ?? "";
    const shown = rest[0] ?? "";
    return /^(?:Create|Edit|Overwrite|Write) file$/i.test(header) &&
      path !== "" &&
      shown !== "" &&
      (isAbsolute(shown) ? shown : join(request.cwd, shown)) === path
      ? "exact"
      : undefined;
  }
  return undefined;
}

/** A dialog's text, whatever the width it is drawn at. */
const flat = ({ body, question, options }: ParsedAsk) =>
  squashed(
    [
      ...unmarked(body.filter((l) => !SEPARATOR.test(l))),
      question,
      ...options.map((o) => `${o.index}.${o.text}`),
    ].join(""),
  );

/** The reading of a dialog no request binds to: `other`, its question only, never text the session drew. */
export function unboundReading(ask: ParsedAsk): AskReading {
  return {
    action: { kind: "other", inScope: false, summary: summaryOf(ask.question) },
    approvable: false,
  };
}

/** A dialog the node has open: how it was read, from which request, and the last report by then. */
export type OpenAsk = {
  /** As it was first drawn: a later drawing is held against this one, never against one between. */
  parsed: ParsedAsk;
  reading: AskReading;
  /** The request the dialog shows; until one does, it reads as `other`. */
  request?: ToolRequest;
  seen: number;
};

type Report = { request?: ToolRequest; at: number; seq: number };
/** Reports kept of one turn; past it, no agent approves anything in that turn. */
const MAX_REPORTS = 200;

/**
 * The permission requests a session's CLI reported, and which dialog each may
 * be. Claude Code reports a request just before it shows its dialog, one at a
 * time, so a dialog is read from the newest request only, once, and only from
 * one that came after the previous dialog left the screen: an older request
 * can never lend its reading to a dialog that happens to show its text. A
 * command that shows only `partly` binds when no other request came since that
 * dialog, and is the operator's alone to approve.
 */
export class PermissionRequests {
  /** Of this turn, in the order they came; `request` is missing when the CLI's report could not be read. */
  private reports: Report[] = [];
  private lost = false;
  private taken = 0;
  private after = 0;
  /** The last report so far, by its number. */
  last = 0;

  /** A report; one that could not be read still replaces the one before, and binds nothing. */
  add(request: ToolRequest | undefined, at = Date.now()): void {
    this.reports.push({ ...(request ? { request } : {}), at, seq: ++this.last });
    if (this.reports.length > MAX_REPORTS) {
      this.reports.shift();
      this.lost = true;
    }
  }

  /** A dialog was on screen until `at`: no request from before then is a later dialog's. */
  closeBefore(at: number): void {
    this.after = Math.max(this.after, at);
  }

  /** The turn is over: every request is resolved. */
  clear(at = Date.now()): void {
    this.reports = [];
    this.lost = false;
    this.closeBefore(at);
  }

  /**
   * Whether `now` is still the dialog `open`, be it drawn again for a terminal
   * of another size. Once another request was reported it may be that one's: it
   * is the same only when all of it shows and it is the very same drawing, or
   * when it shows the request `open` was read from and none of the newer ones.
   */
  same(now: ParsedAsk, open: OpenAsk): boolean {
    const newer = this.reports.filter((report) => report.seq > open.seen);
    const own = open.request && renders(now, open.request);
    // What does not all show, or not as it was written, can look just like another's.
    if (newer.length && (now.cut || own === "partly")) return false;
    if (now.fingerprint === open.parsed.fingerprint) return true;
    if (newer.some((report) => couldBe(now, report))) return false;
    // An edit is told by what it changes, which only its drawing says, and not at every width alike.
    if (open.request) return own !== undefined && !EDITS.has(open.request.tool);
    // Nor can it be told from a newer one's whose report says nothing the screen shows.
    if (newer.length) return false;
    return !this.reports.some((report) => couldBe(now, report)) && flat(now) === flat(open.parsed);
  }

  /** Whether `now` shows all that tells the request `open` was read from: no other looks the same. */
  whole(now: ParsedAsk, open: OpenAsk): boolean {
    return open.request !== undefined && renders(now, open.request) === "exact";
  }

  /**
   * Whether an agent may say yes to `now`: all of the request it was read from
   * shows, and so it would be for every other request of this turn it could be
   * about (the same words in another folder are another command).
   */
  approvable(now: ParsedAsk, open: OpenAsk, folder: string): boolean {
    return (
      !this.lost &&
      open.reading.approvable &&
      this.whole(now, open) &&
      this.reports
        .filter((report) => couldBe(now, report))
        .every(({ request }) => request && classifyRequest(request, folder).approvable)
    );
  }

  /** The newest request and its reading, if it is new since the last dialog and this dialog shows it; taken once. */
  take(ask: ParsedAsk, folder: string): { request: ToolRequest; reading: AskReading } | undefined {
    const newest = this.reports.at(-1);
    if (!newest?.request || newest.seq <= this.taken || newest.at <= this.after) return undefined;
    const shown = renders(ask, newest.request);
    if (!shown) return undefined;
    const alone = this.reports.filter((report) => report.at > this.after).length === 1;
    if (shown === "partly" && !alone) return undefined;
    this.taken = newest.seq;
    const reading = classifyRequest(newest.request, folder);
    return {
      request: newest.request,
      reading: shown === "partly" ? { ...reading, approvable: false } : reading,
    };
  }
}

/** Whether a dialog could be about a report: it shows its request, or the node could not read that. */
const couldBe = (ask: ParsedAsk, { request }: Report) =>
  !request || renders(ask, request) !== undefined;
