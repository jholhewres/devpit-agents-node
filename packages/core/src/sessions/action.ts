import { basename, isAbsolute, join } from "node:path";
import type { AskAction, SessionAsk } from "@devpit/protocol";
import { namesIn, newBudget } from "../canonical.ts";
import { type Mask, maskTold } from "../mask.ts";
import type { ParsedAsk } from "./ask.ts";
import { mayRunPrograms } from "./git-programs.ts";
import {
  commandsOf,
  inside,
  isSecret,
  judgeOf,
  type Placed,
  readsInside,
  showsSecret,
  words,
} from "./guard.ts";
import { newScan, type Scan } from "./secret-names.ts";
import { mayOnWord } from "./word.ts";

/**
 * A tool call Claude Code asked permission for, as its PermissionRequest hook
 * reported it: the tool, the fields of its input the node reads, and the
 * folder it runs in. Exact, unlike the screen, which a command can draw on.
 */
export type ToolRequest = {
  tool: string;
  input: Record<string, string>;
  cwd: string;
  /** Every argument as it came, for the operator to read; nothing is decided by it. */
  shown?: { input?: Record<string, unknown> | undefined; cut: boolean };
};

/** What a prompt would let happen, and whether an agent may approve it for the operator. */
export type AskReading = {
  action: AskAction;
  approvable: boolean;
  /** Not by itself, but on the operator's own word in the chat, where this computer allows that. */
  onWord?: boolean;
};

const BASH = "Bash";
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const READS = new Set(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
/** What a tool call is shown as: a command, a change to a file, a file read, or its arguments. */
export const shape = (tool: string): "command" | "edit" | "read" | "other" =>
  tool === BASH
    ? "command"
    : EDITS.has(tool)
      ? "edit"
      : tool === "Read" || tool === "NotebookRead"
        ? "read"
        : "other";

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
/** `git`, with the options it may take before its own command (`git -C x push`). */
const GIT = "\\bgit(?:\\s+-{1,2}[A-Za-z][\\w-]*(?:[ =][^\\s;&|]+)?){0,6}\\s+";
/** Named anywhere in a command, the first of these is what it is: the worst come first. */
const ANYWHERE: [RegExp, AskAction["kind"]][] = [
  [
    new RegExp(
      `\\b(?:rm|rmdir|shred|truncate|dd|mkfs\\S*|sudo|su|doas|pkexec)\\b|${GIT}(?:reset\\s+--hard|clean|branch\\s+-D|stash\\s+(?:drop|clear)|filter-branch)\\b|\\s-delete\\b`,
    ),
    "destructive",
  ],
  [/\b(?:ssh|scp|sftp|rsync)\b/, "production"],
  [
    /\b(?:kubectl|helm|terraform|vercel|netlify|wrangler|flyctl|deploy|publish)\b|\bdocker\s+push\b/,
    "deploy",
  ],
  [new RegExp(`${GIT}push\\b`), "push"],
  [/\bgh\s+pr\b/, "pr"],
  [new RegExp(`${GIT}commit\\b`), "commit"],
];
/**
 * What shows nothing, turns the text around it, or reads as a plain space and
 * is another: one name may hold it where one that looks the same does not.
 */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** Each of those is shown as its code: what is read is what runs. */
export const visible = (text: string) =>
  text.replace(UNSEEN, (c) =>
    c === " " || c === "\n" || c === "\t" ? c : `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );

/** Why what a call would do is not told. */
export type Withheld = NonNullable<SessionAsk["withheld"]>;
/** The same, for who reads only the summary. */
const ONLY_THERE: Record<Withheld, string> = {
  secret: "a command shown only in the session: it may hold a secret",
  too_long: "a command shown only in the session, where Page Up shows its start: it is too long",
};

/** What the wire takes of a command. */
const COMMAND_MAX = 16_384;

/**
 * A command as it may leave the computer: whole, or not at all when it is too
 * long or when any of it may be a secret. Whatever was hidden of it could be
 * what runs, and nobody can decide on the rest alone.
 */
export function tellCommand(
  command: string,
  mask: Mask,
): { text: string } | { text?: undefined; withheld: Withheld } {
  const long = { withheld: "too_long" } as const;
  if (command.length > COMMAND_MAX) return long;
  if (mask(command, "whole") === undefined) return { withheld: "secret" };
  const text = visible(command).toWellFormed();
  return text.length > COMMAND_MAX ? long : { text };
}

/** What a prompt asks, whole or not at all: it may name a file with a secret in its name. */
export const tellQuestion = (question: string, mask: Mask = maskTold): string =>
  mask(question, "whole") ?? "A question shown only in the session: it may hold a secret";

/** Text the wire carries as a label: no secret, nothing unseen, bounded. */
function summaryOf(text: string, mask: Mask = maskTold): string {
  return mask(text).replace(UNSEEN, " ").replace(/\s+/g, " ").trim().slice(0, 480);
}

/** The kind of a command: a plain one by its name, raised by anything critical it names. */
export function commandKind(command: string): AskAction["kind"] {
  const worst = ANYWHERE.find(([re]) => re.test(command))?.[1];
  const argv = words(command);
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
  const argv = words(command);
  if (!argv || !inside(".", cwd, folder)) return false;
  const budget = newBudget();
  return [...new Set(argv.slice(1))].every((a) => {
    if (!inside(a, cwd, folder, budget)) return false;
    if (!a.startsWith("-")) return true;
    // A flag's value is a path too; one attached without `=` is not read apart.
    return a.includes("=")
      ? inside(a.slice(a.indexOf("=") + 1), cwd, folder, budget)
      : namesIn(a).length === 1;
  });
}

/** The kinds of a command, the worst first. */
const WORST: AskAction["kind"][] = [
  "destructive",
  "production",
  "deploy",
  "push",
  "pr",
  "commit",
  "test",
  "other",
  "read",
];

/** One plain command as it is judged, whether it stands alone or in a line. */
function readCommand(command: string, cwd: string, folder: string, scan?: Scan) {
  let kind = commandKind(command);
  // A git that came to be asked about may run what its repository names.
  if (kind === "other" && words(command)?.[0] !== "git" && readsInside(command, cwd, folder))
    kind = "read";
  const inScope = argsInside(command, cwd, folder);
  const approvable = kind === "read" && inScope && !showsSecret(command, cwd, folder, scan);
  return { kind, inScope, approvable };
}

/** How long the node, which waits for it, looks into a repository for one request. */
const GIT_MS = 500;

/**
 * A line of several commands: the worst of them is what it is. An agent
 * approves it only on the operator's word, and only when each command is one
 * it could approve so alone, or one the guard would not ask about.
 */
function readLine(line: string, commands: Placed[], folder: string) {
  // The node waits for it: no more than for one command.
  const scan = newScan();
  const each = commands.map(({ command, places }) => ({
    placed: { command, places },
    read: places.map((cwd) => ({ cwd, ...readCommand(command, cwd, folder, scan) })),
  }));
  const read = each.flatMap((one) => one.read);
  const whole = commandKind(line);
  const kinds = [...read.map((one) => one.kind), ...(whole === "other" ? [] : [whole])];
  const kind = WORST.find((one) => kinds.includes(one)) ?? "other";
  const covered = () => {
    const left = each.filter(
      ({ placed: { command }, read }) =>
        !read.every(({ approvable, cwd, kind, inScope }) => {
          const action = { kind, inScope, summary: "" };
          const request = { tool: BASH, input: { command }, cwd };
          return approvable || mayOnWord(request, folder, action, scan);
        }),
    );
    const mayRun = (top: string) => mayRunPrograms(top, Date.now() + GIT_MS);
    const judge = judgeOf({ folder, folders: [folder], mayRun }, scan);
    return left.every(({ placed }) => {
      const said = judge(placed);
      return !said || said.decision === "allow";
    });
  };
  const onWord = covered();
  // Of a line with a command the node does not know, nobody can say where it stays.
  return { kind, inScope: onWord && read.every((one) => one.inScope), onWord };
}

/**
 * What a permission request would let happen, from Claude Code's own report of
 * the call, and whether an agent may approve it for the operator. An agent may
 * approve only a plain read in the folder: a read-only command other than git
 * (whose repository config can run programs), or a file read, and neither of a
 * file whose name says it holds a secret. An edit always
 * goes to the operator. Too much in a folder turns an edit into code that runs
 * unasked later (settings, hooks, git config, MCP servers, subagents), and an
 * operator who does not want to be asked sets the level to `default`. Tests
 * and commits run the session's own code and hooks, so they go to the
 * operator too, like every critical action.
 */
export function classifyRequest(
  request: ToolRequest,
  folder: string,
  mask: Mask = maskTold,
): AskReading {
  const { tool, input, cwd } = request;
  if (tool === BASH) {
    const command = input.command ?? "";
    const told = tellCommand(command, mask);
    const summary =
      told.text === undefined ? ONLY_THERE[told.withheld] : summaryOf(told.text, mask);
    // Nobody answers for the operator what the operator was not shown.
    const shown = told.text !== undefined;
    const commands = words(command) ? undefined : commandsOf(command, cwd, folder);
    if (commands) {
      const { kind, inScope, onWord } = readLine(command, commands, folder);
      const action: AskAction = { kind, inScope, summary };
      return { action, approvable: false, ...(shown && onWord ? { onWord } : {}) };
    }
    const { kind, inScope, approvable: plain } = readCommand(command, cwd, folder);
    const action: AskAction = { kind, inScope, summary };
    const approvable = plain && shown;
    const onWord = !approvable && shown && mayOnWord(request, folder, action);
    return { action, approvable, ...(onWord ? { onWord } : {}) };
  }
  const path = input.file_path ?? input.notebook_path ?? input.path ?? "";
  if (EDITS.has(tool) || READS.has(tool)) {
    const inScope = path !== "" && inside(path, cwd, folder);
    const kind = EDITS.has(tool) ? "edit" : "read";
    // A search reaches past its path through its pattern: never cleared here.
    const search = tool === "Glob" || tool === "Grep";
    const told = mask(path, "whole") !== undefined;
    const summary = told
      ? summaryOf(`${tool} ${path}`, mask)
      : `${tool} of a file shown only in the session: its name may hold a secret`;
    const action: AskAction = { kind, inScope, summary };
    const approvable = kind === "read" && inScope && !search && told && !isSecret(path, cwd);
    const onWord = !approvable && told && mayOnWord(request, folder, action);
    return { action, approvable, ...(onWord ? { onWord } : {}) };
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

/** What a dialog about an edit starts with. */
const EDIT_HEADER = /^(?:Create|Edit|Overwrite|Write) file\b/i;
/** What Claude Code 2.1.346 draws before each line of a command that takes more than one, or is long. */
const MARK = /^│(?: |$)/;
/** A command of one line has no mark up to here. */
const UNMARKED_MAX = 80;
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
 * Whether lines with no mark are a short command's one line, broken by a narrow
 * screen. What the break does to its spaces is not known by then.
 */
function brokenShort(drawn: string[], command: string): boolean {
  let left = spaced(command).trim();
  if (drawn.length < 2 || /\n/.test(command.trim()) || command.length > UNMARKED_MAX) return false;
  return (
    drawn.every((line) => {
      const piece = spaced(line).trim();
      const fits = piece !== "" && left.startsWith(piece);
      left = left.slice(piece.length).trimStart();
      return fits;
    }) && left === ""
  );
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
  const header = ask.body.find(Boolean) ?? "";
  if (request.tool === BASH) {
    const command = request.input.command ?? "";
    const end = ask.cut ? ask.body.findIndex((l) => SEPARATOR.test(l)) : 0;
    const shown = ask.cut
      ? ask.body.slice(0, Math.max(0, end))
      : /^Bash command$/i.test(header)
        ? between(ask.body)
        : undefined;
    if (!shown || !command.trim()) return undefined;
    const marked = shown.length > 1 || command.length > UNMARKED_MAX;
    if (marked && shown.every((l) => MARK.test(l))) {
      const drawn = unmarked(shown).filter((l) => l.trim());
      const own = command.split("\n").filter((l) => l.trim());
      if (!ask.cut && unbroken(drawn, own)) return "exact";
      return drawn.length && broken(drawn, own, ask.cut) ? "partly" : undefined;
    }
    if (ask.cut) return undefined;
    if (lines(shown.join("\n")) === lines(command)) return "exact";
    return brokenShort(shown, command) ? "partly" : undefined;
  }
  if (EDITS.has(request.tool)) {
    const path = request.input.file_path ?? request.input.notebook_path ?? "";
    // Taller than the screen, only its question names the file.
    if (ask.cut) return path && named(ask.question) === basename(path) ? "partly" : undefined;
    // Over the change, under what hooks said of it; broken by the screen when it is long.
    const change = ask.body.findIndex((l) => SEPARATOR.test(l));
    const over = ask.body.slice(0, Math.max(0, change)).filter(Boolean).slice(1);
    const shows = [1, 2, 3, 4].some((count) => {
      const shown = over.slice(-count).join("");
      return shown !== "" && (isAbsolute(shown) ? shown : join(request.cwd, shown)) === path;
    });
    return EDIT_HEADER.test(header) && path !== "" && shows ? "exact" : undefined;
  }
  if (shape(request.tool) === "read") {
    if (ask.cut) return undefined;
    // Named whole, with the lines it wants after it, when it wants some.
    const path = squashed(request.input.file_path ?? request.input.notebook_path ?? "");
    const shown = /^Read file\b/.test(header) && squashed(between(ask.body)?.join("") ?? "");
    const call = `${request.tool}(${path}`;
    return path && shown && (shown === `${call})` || shown.startsWith(`${call}·lines`))
      ? "exact"
      : undefined;
  }
  return EDITS.has(request.tool) ? undefined : showsCall(ask, request);
}

/** The file an edit's question names: its last part alone. */
const named = (question: string) =>
  /^Do you want to (?:make this edit to|create|overwrite) (.+)\?$/.exec(question)?.[1];

/** The server and the tool in the CLI's name for an MCP tool. */
const MCP = /^mcp__(.+?)__(.+)$/;

/**
 * Whether a dialog shows another tool's call: the server of an MCP tool over
 * the arguments, and every argument. With some that it does not show, or with
 * nothing but the tool's name, it shows it `partly`.
 */
function showsCall(
  { body, cut }: ParsedAsk,
  { tool, shown }: ToolRequest,
): "exact" | "partly" | undefined {
  const server = MCP.exec(tool)?.[1];
  const said = (title: string | undefined) => title?.split(" — ")[0] ?? "";
  // Some are drawn by a name to read (`Claude Artifacts`): alike, not the same.
  const like = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const same = (title: string | undefined) =>
    said(title).replace(/[^A-Za-z0-9_-]/g, "_") === server;
  const from = (title: string | undefined) =>
    same(title) || (server !== undefined && like(said(title)) === like(server));
  // Taller than the screen, what is under the arguments still says whose tool it is.
  if (cut) {
    const about = body.findLast((l) => /^About the .+ — .+:$/.test(l));
    return server && about && from(about.slice("About the ".length)) ? "partly" : undefined;
  }
  const inner = between(body);
  if (!inner || !/^Tool use\b/.test(body.find(Boolean) ?? "")) return undefined;
  const drawn = squashed(inner.map((l) => l.replace(MARK, "")).join(""));
  const given = Object.entries(shown?.input ?? {});
  const args = given.map(([, value]) =>
    squashed(typeof value === "string" ? value : (JSON.stringify(value) ?? "")),
  );
  const all = args.length > 0 && !shown?.cut && args.every((arg) => drawn.includes(arg));
  if (server) {
    const title = body.slice(
      0,
      body.findIndex((l) => SEPARATOR.test(l)),
    );
    const named = title.filter((l) => l.endsWith("(MCP)") && from(l));
    if (!named.length) return undefined;
    return all && named.some(same) && shows(drawn, given) ? "exact" : "partly";
  }
  if (all) return "exact";
  return drawn === tool || args.some((arg) => arg.length > 3 && drawn.includes(arg))
    ? "partly"
    : undefined;
}

/** Whether a drawing is these arguments and nothing else, each under its name: `to: "ana"`. */
function shows(drawn: string, given: [string, unknown][]): boolean {
  let at = 0;
  for (const [name, value] of given) {
    if (!drawn.startsWith(squashed(`${name}:`), at)) return false;
    at += squashed(`${name}:`).length;
    const json = squashed(JSON.stringify(value) ?? "");
    const forms =
      typeof value === "string" ? [squashed(`"${value}"`), json, squashed(value)] : [json];
    const form = forms.find((f) => drawn.startsWith(f, at));
    if (form === undefined) return false;
    at += form.length;
  }
  return at === drawn.length;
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

/**
 * Whether two drawings may be one dialog: the same text, or, of one taller than
 * the screen, the end the other shows too. Each size shows another part of its top.
 */
const alike = (a: ParsedAsk, b: ParsedAsk) => {
  const [short, long] = flat(a).length <= flat(b).length ? [a, b] : [b, a];
  return short.cut ? flat(long).endsWith(flat(short)) : flat(short) === flat(long);
};

/** A running time, as the CLI writes it: `1m 32s`. */
const CLOCK = /\b\d+[hms](?: \d+[ms])*\b/g;
/** The CLI's own line while it works: `✶ Crunching… (1m 32s · ↓ 430 tokens)`. */
const WORKING = /^[·✢✳✶✻✽*] \S.{0,80}… \((?:\d+[hms] ?)+(?: ?· .{0,80})?\)$/;

/**
 * A dialog's lines with what only counts the time left out. What the call may have written keeps
 * its clocks, as `sleep 5s` and `sleep 9s` are two commands: all between the separators, all the
 * lines with a command's mark and, unless `alone`, all that no separator tells from the call.
 */
function timeless({ body, cut, question, options }: ParsedAsk, alone: boolean): string {
  const first = body.findIndex((l) => SEPARATOR.test(l));
  const last = body.findLastIndex((l) => SEPARATOR.test(l));
  // Over an edit is its path, which may hold what looks like a time.
  const edit = EDIT_HEADER.test(body.find(Boolean) ?? "");
  const lines = body.map((line, i) => {
    if (edit && i < first) return line;
    const apart = first >= 0 && (i > last || (!cut && i < first));
    if (MARK.test(line)) return line;
    if (apart) return line.replace(CLOCK, "0s");
    return alone && (first < 0 || i < first) && WORKING.test(line) ? "" : line;
  });
  return [cut, ...lines, question, ...options.map((o) => `${o.index}.${o.text}`)].join("\n");
}

/** A dialog's words, those that may be its call's apart from the CLI's: with no separators, only marks tell. */
function wordsOf({ body, cut, question, options }: ParsedAsk): { call: string; cli: string } {
  const first = body.findIndex((l) => SEPARATOR.test(l));
  const last = body.findLastIndex((l) => SEPARATOR.test(l));
  const calls = (line: string, i: number) => MARK.test(line) || (i <= last && (cut || i >= first));
  // Where each of the call's lines stood stays told.
  const cli = body.map((l, i) => (calls(l, i) ? "\0" : l));
  return {
    call: body.filter(calls).join("\n"),
    cli: [...cli, question, ...options.map((o) => `${o.index}.${o.text}`)].join("\n"),
  };
}

/** What the CLI says on a prompt that nobody answers, broken over lines at any of its spaces. */
const COUNTDOWN =
  /automatically\s+block\s+this\s+request\s+in\s+(\d[\w\s:]{0,40}),\s+to\s+avoid\s+holding\s+up\s+an\s+unattended\s+session/;
/** How far the time it counts may be from the node's own clock: it is read, and drawn, a little late. */
const DRIFT_S = 3;

/** A time in seconds, and its smallest unit: `2 minutes` stays so for a minute. */
function secondsOf(time: string): { all: number; unit: number } | undefined {
  const parts = /^\d+(?::[0-5]\d){1,2}$/.test(time)
    ? time.split(":").map((n, i, { length }) => [Number(n), 60 ** (length - 1 - i)] as const)
    : /^(?:\d+\s*(?:h|m|s|hours?|minutes?|seconds?)(?:\s+|$))+$/.test(time)
      ? [...time.matchAll(/(\d+)\s*([hms])/g)].map(
          ([, n, of]) => [Number(n), of === "h" ? 3600 : of === "m" ? 60 : 1] as const,
        )
      : [];
  if (!parts.length) return undefined;
  return {
    all: parts.reduce((sum, [n, unit]) => sum + n * unit, 0),
    unit: Math.min(...parts.map(([, unit]) => unit)),
  };
}

/**
 * Whether two drawings are alike but for the CLI's countdown, which went down as much as the
 * clock went on: one that starts again is another prompt's. Nothing else may differ, so a call
 * that writes the CLI's words can only pass for one that says the same.
 */
function countedDown(now: ParsedAsk, was: ParsedAsk, elapsedMs: number): boolean {
  if (now.cut !== was.cut) return false;
  const [shown, drawn] = [wordsOf(now), wordsOf(was)];
  const left = secondsOf(COUNTDOWN.exec(shown.cli)?.[1] ?? "");
  const before = secondsOf(COUNTDOWN.exec(drawn.cli)?.[1] ?? "");
  if (!left || !before || shown.call !== drawn.call) return false;
  const slack = DRIFT_S + (left.unit > 1 || before.unit > 1 ? Math.max(left.unit, before.unit) : 0);
  return (
    shown.cli.replace(COUNTDOWN, "\x01") === drawn.cli.replace(COUNTDOWN, "\x01") &&
    left.all <= before.all &&
    Math.abs(before.all - left.all - elapsedMs / 1000) <= slack
  );
}

/** What changed between two drawings, by its shape alone: `aaa 00a`. For the log, which holds no text. */
export function changedShape(now: ParsedAsk, before: ParsedAsk): string {
  const at = now.fingerprint.split("\n");
  const was = before.fingerprint.split("\n");
  const line = at.findIndex((l, i) => l !== was[i]);
  const shape = (at[line] ?? "").replace(/\p{L}/gu, "a").replace(/\d/g, "0").slice(0, 80);
  return `${at.length - was.length} lines, ${line} of ${at.length}: ${shape}`;
}

/**
 * A dialog's question, after the MCP tool it is about and what that tool does, as the CLI
 * draws them: "Do you want to proceed?" alone says neither. Text to read, which binds nothing.
 * The name is the title's alone, over the call, which may write any line it likes.
 */
export function questionOf({ body, cut, question }: ParsedAsk): string {
  const first = body.findIndex((l) => SEPARATOR.test(l));
  const over = body.slice(0, Math.max(first, 0)).filter(Boolean);
  if (cut || over[0] !== "Tool use" || !over.at(-1)?.endsWith("(MCP)")) return question;
  const title = over.slice(1).join(" ").slice(0, -"(MCP)".length).trim();
  const tool = title.replace(/(?: Tool)?:$/, "");
  if (!tool) return question;
  const under = body.slice(body.findLastIndex((l) => SEPARATOR.test(l)) + 1);
  const about = under.findIndex(Boolean);
  const does =
    under[about] === `About the ${title}` ? (under[about + 1] ?? "").replace(MARK, "").trim() : "";
  return `${tool.slice(0, 200)}${does ? ` (${does.slice(0, 200)})` : ""}\n${question}`;
}

/** The reading of a dialog no request binds to: `other`, its question and the tool it names, no more of what is drawn. */
export function unboundReading(ask: ParsedAsk, mask: Mask = maskTold): AskReading {
  const summary = summaryOf(tellQuestion(questionOf(ask), mask), mask);
  return {
    action: { kind: "other", inScope: false, summary },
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
  /** It shows only part of that request. */
  partly?: boolean;
  /** That request is one of several reported at once, so not the newest. */
  batched?: boolean;
  seen: number;
  /** When it was drawn as `parsed`; without it, no countdown is told from another dialog's. */
  drawnAt?: number;
};
/** What a dialog is read from. */
type Taken = Required<Pick<OpenAsk, "request" | "reading" | "partly" | "batched">>;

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
 * dialog, and is the operator's alone to approve. Files read at once are the
 * exception: the CLI reports them all before the first dialog, which says the
 * whole path of its own. So are other calls made at once: while the first
 * of them has its dialog the rest wait, and each later dialog is told with the one
 * of them that it shows whole, if it could be about no other. Those are the
 * operator's alone to approve.
 */
export class PermissionRequests {
  /** Of this turn, in the order they came; `request` is missing when the CLI's report could not be read. */
  private reports: Report[] = [];
  private lost = false;
  private taken = 0;
  /** The reads of a batch whose dialog came, by their number. */
  private readonly used = new Set<number>();
  private after = 0;
  /** Those reported beside a call whose dialog was told, by their number: theirs come next. */
  private readonly beside = new Set<number>();
  /** The dialog on screen was told with its call. */
  private told = false;
  /** The report the dialog on screen was told with, by its number. */
  private shown: number | undefined;
  /** The last report when it was. */
  private shownAt = 0;
  /** The last report so far, by its number. */
  last = 0;

  /** A report; one that could not be read still replaces the one before, and binds nothing. */
  add(request: ToolRequest | undefined, at = Date.now()): void {
    // A call made since: what comes up now may be about it.
    if (!this.told && at > this.after) this.beside.clear();
    this.reports.push({ ...(request ? { request } : {}), at, seq: ++this.last });
    if (this.reports.length > MAX_REPORTS) {
      this.reports.shift();
      this.lost = true;
    }
  }

  /** A dialog was on screen until `at`: no request from before then is a later dialog's. */
  closeBefore(at: number): void {
    for (const { at: came, seq } of this.reports)
      if (came > this.after && came <= at) this.beside.add(seq);
    // One of them was that dialog's, and nobody can say which.
    if (!this.told) this.beside.clear();
    this.told = false;
    // With a report since, what took its place may be the same dialog: its own call waits still.
    if (this.shown !== undefined && this.last > this.shownAt) this.used.delete(this.shown);
    this.shown = undefined;
    this.after = Math.max(this.after, at);
  }

  /** The turn is over: every request is resolved. */
  clear(at = Date.now()): void {
    this.reports = [];
    this.used.clear();
    this.lost = false;
    this.told = false;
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
    // So can one made at once with it, that still waits.
    if (open.request && own !== "exact" && this.pending().length) return false;
    // A call reported since that shows the same words is another: maybe in another folder.
    if (open.request && newer.some(({ request }) => !request || renders(now, request) === "exact"))
      return false;
    if (now.fingerprint === open.parsed.fingerprint)
      // One that counts down shows the same time again only as another prompt's.
      return (
        open.drawnAt === undefined ||
        !COUNTDOWN.test(wordsOf(now).cli) ||
        countedDown(now, open.parsed, Date.now() - open.drawnAt)
      );
    // A clock beside the call runs on, and it is the same dialog.
    if (!newer.length && this.ticked(now, open.parsed, open.drawnAt)) return true;
    if (newer.some((report) => couldBe(now, report))) return false;
    if (open.request?.tool === BASH) return own !== undefined;
    // An edit is told by what it changes, which only its drawing says, and not at every width alike.
    if (open.request && EDITS.has(open.request.tool)) return false;
    // Another call of the same tool may show all that this one does, and more.
    if (open.request) return own !== undefined && flat(now) === flat(open.parsed);
    // Nor can it be told from a newer one's whose report says nothing the screen shows.
    if (newer.length) return false;
    return !this.reports.some((report) => couldBe(now, report)) && alike(now, open.parsed);
  }

  /** Whether only a clock moved since a dialog was drawn as `was`, at `drawnAt`. */
  ticked(now: ParsedAsk, was: ParsedAsk, drawnAt?: number): boolean {
    const alone = !this.lost && !this.pending().length;
    if (timeless(now, alone) === timeless(was, alone)) return true;
    return drawnAt !== undefined && countedDown(now, was, Date.now() - drawnAt);
  }

  /**
   * Whether `now` can only be the dialog `open`, still there after its key: nothing
   * was reported since `last`, and no other request could be it.
   */
  still(now: ParsedAsk, open: OpenAsk, last: number): boolean {
    return (
      !this.lost &&
      this.last === last &&
      this.whole(now, open) &&
      (flat(now) === flat(open.parsed) ||
        (open.drawnAt !== undefined && countedDown(now, open.parsed, Date.now() - open.drawnAt))) &&
      this.same(now, open) &&
      this.reports.filter((report) => couldBe(now, report)).length === 1
    );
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

  /**
   * Whether an agent may say yes to `now` on the operator's word: all that tells
   * the request it was read from shows, none reported since could be it, and
   * its files are still such as may be: they may have changed while it waited.
   */
  onWord(now: ParsedAsk, open: OpenAsk, folder: string): boolean {
    const still = open.request && classifyRequest(open.request, folder);
    return (
      (still?.approvable || still?.onWord === true) &&
      !this.lost &&
      open.reading.onWord === true &&
      this.whole(now, open) &&
      !this.reports.some((report) => report.seq > open.seen && couldBe(now, report))
    );
  }

  /** The last dialog fits the newest request and another that waits too. */
  unclear = false;

  /** The newest request and its reading, if it is new since the last dialog and this dialog shows it; taken once. */
  take(ask: ParsedAsk, folder: string, mask: Mask = maskTold): Taken | undefined {
    const newest = this.reports.at(-1);
    const due = newest?.request && newest.seq > this.taken && newest.at > this.after;
    const shown = due ? renders(ask, newest.request as ToolRequest) : undefined;
    const open = this.open();
    // One that no dialog was told with may wait still, whatever closed since.
    const others = this.reports.filter(
      (r) =>
        r !== newest &&
        (r.at > this.after || open.includes(r) || (!this.used.has(r.seq) && couldBe(ask, r))),
    );
    const told =
      shown === "exact"
        ? !others.some((r) => this.rivals(ask, r, newest?.request))
        : !others.length;
    const report = shown && told ? newest : (this.batch(ask) ?? this.waiting(ask));
    this.unclear = shown !== undefined && !report;
    if (!report?.request) {
      // Told with one before, and it may be another's: nobody can say whose it was.
      this.told = false;
      return undefined;
    }
    const batched = report !== newest;
    if (!batched) this.taken = report.seq;
    this.used.add(report.seq);
    this.told = true;
    this.shown = report.seq;
    this.shownAt = this.last;
    const { request } = report;
    const reading = classifyRequest(request, folder, mask);
    const partly = !batched && shown === "partly";
    // An agent approves a command whose dialog shows all of it, and nothing else.
    const approvable = reading.approvable && !partly && !batched && request.tool === BASH;
    const { action } = reading;
    const onWord =
      !approvable &&
      !partly &&
      (!batched || bothReads(request, request)) &&
      (reading.approvable || reading.onWord === true);
    return {
      request,
      reading: { action, approvable, ...(onWord ? { onWord } : {}) },
      partly,
      batched,
    };
  }

  /** Those a dialog that comes up now may be about. */
  private pending(): Report[] {
    return this.reports.filter(
      ({ at, seq }) => !this.used.has(seq) && (at > this.after || this.beside.has(seq)),
    );
  }

  /** The same, with the one the dialog on screen was told with: it is not answered yet. */
  private open(): Report[] {
    const pending = this.pending();
    return this.reports.filter((r) => r.seq === this.shown || pending.includes(r));
  }

  /**
   * Of several calls made at once, the one a dialog shows whole, when it could be
   * about no other that waits. None while one of them was not read, or may draw a
   * dialog's own lines: what shows would not be all there is of it.
   */
  private waiting(ask: ParsedAsk): Report | undefined {
    const pending = this.open();
    if (this.lost || pending.some(({ request }) => !request || draws(request))) return undefined;
    // The one it was told with is told again only when another came since.
    const one = pending.findLast(
      ({ request, seq }) =>
        (seq !== this.shown || this.last > this.shownAt) &&
        request &&
        renders(ask, request) === "exact",
    );
    return one && !pending.some((r) => r !== one && this.rivals(ask, r, one.request))
      ? one
      : undefined;
  }

  /** Why `take` told no call for this dialog. */
  whyNot(ask: ParsedAsk): Unread {
    const pending = this.pending();
    if (!pending.length) return "no_report";
    if (pending.some(({ request }) => !request)) return "unreadable";
    return pending.some((report) => couldBe(ask, report)) ? "several" : "other_call";
  }

  /**
   * Whether a dialog that shows all of the newest request could be about
   * another that waits too. A command is told by its words, and runs where it
   * was asked; of any other call the dialog may show what both have alike.
   */
  private rivals(ask: ParsedAsk, other: Report, newest?: ToolRequest): boolean {
    const { request } = other;
    if (newest?.tool === BASH)
      return (
        request !== undefined &&
        (request.cwd !== newest.cwd || request.input.command !== newest.input.command) &&
        couldBe(ask, other)
      );
    return couldBe(ask, other) && !Bun.deepEquals(request, newest);
  }

  /**
   * Of the files the CLI last asked to read, all at once, the one a dialog
   * names and none named before it. None when a path could draw lines of its own.
   */
  private batch(ask: ParsedAsk): Report | undefined {
    const last = this.reports.findLastIndex(
      ({ request }) => !request || shape(request.tool) !== "read",
    );
    const reads = this.reports.slice(last + 1);
    const odd = ({ request }: Report) =>
      /[\p{Cc}\p{Zl}\p{Zp}]/u.test(Object.values(request?.input ?? {}).join(""));
    if (reads.some(odd)) return undefined;
    return reads.find(
      ({ request, seq }) => !this.used.has(seq) && request && renders(ask, request) === "exact",
    );
  }
}

/** Why a prompt is told without its call, as a code. */
export type Unread = "no_report" | "unreadable" | "other_call" | "several";

/** Two file reads, of which each dialog names its own. */
export const bothReads = (one: ToolRequest | undefined, other: ToolRequest): boolean =>
  one !== undefined && shape(one.tool) === "read" && shape(other.tool) === "read";

/** Whether a call holds what could draw a dialog's own lines, or was not seen whole. */
const draws = ({ input, shown }: ToolRequest) =>
  shown?.cut === true ||
  /[\u2500-\u257f]{3}|[^\P{Cc}\n\t]|[\p{Zl}\p{Zp}]/u.test(
    Object.values(input).join("\n") + textsOf(shown?.input).join("\n"),
  );

/** Every text in a call's arguments, at any depth. */
const textsOf = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, one]) => [key, ...textsOf(one)])
      : [];

/** Whether a dialog could be about a report: it shows its request, or the node could not read that. */
const couldBe = (ask: ParsedAsk, { request }: Report) =>
  !request || renders(ask, request) !== undefined;
