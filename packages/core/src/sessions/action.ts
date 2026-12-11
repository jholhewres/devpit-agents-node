import type { AskAction } from "@devpit/protocol";
import type { ParsedAsk } from "./ask.ts";
import { inside, readsInside, words } from "./guard.ts";

/** The kinds the Assistant may approve for the operator, in scope; every other falls to the operator. */
export const AGENT_APPROVABLE: readonly AskAction["kind"][] = ["read", "test", "edit", "commit"];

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
/** In a command that is not plain, the worst thing named anywhere in it. */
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

/** Text the wire carries as a label: no control, format or separator character, at most 500. */
function summaryOf(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 480);
}

/** The kind of a command; in a plain one, by its name, never by its quoted text. */
function commandKind(command: string): AskAction["kind"] {
  const plain = command.trim();
  const argv = words(plain);
  if (!argv) return ANYWHERE.find(([re]) => re.test(plain))?.[1] ?? "other";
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
  if (name === "git" && sub === "commit") return "commit";
  if (TEST.test(argv.join(" "))) return "test";
  return "other";
}

/**
 * What a permission prompt would let happen, read from the dialog Claude Code
 * draws: its header, and the command between its separators or the file it
 * names. Conservative: what it cannot read plainly is `other`, out of scope.
 * Screen text is data; the reading only narrows what an agent may answer.
 */
export function classifyAsk(ask: ParsedAsk, folder: string): AskAction {
  const [header = "", ...rest] = ask.body.filter((l) => l && !/^[│|]/.test(l));
  const seps = ask.body.flatMap((l, i) => (SEPARATOR.test(l) ? [i] : []));
  if (/^Bash command$/i.test(header)) {
    const [from, to] = seps;
    // Exactly one command line between exactly two separators, or it is not read.
    const lines =
      seps.length === 2 && from !== undefined && to !== undefined
        ? ask.body.slice(from + 1, to)
        : [];
    const command = lines.length === 1 ? (lines[0] ?? "") : "";
    if (!command || command.includes("…"))
      return { kind: "other", inScope: false, summary: summaryOf(lines.join(" ") || header) };
    let kind = commandKind(command);
    if (kind === "other" && readsInside(command, folder, folder)) kind = "read";
    const argv = words(command);
    const inScope =
      argv !== undefined &&
      argv.slice(1).every((a) => {
        if (!a.startsWith("-")) return inside(a, folder, folder);
        // A flag's value is a path too; one attached without `=` is not read apart.
        return a.includes("=")
          ? inside(a.slice(a.indexOf("=") + 1), folder, folder)
          : !a.includes("/");
      });
    return { kind, inScope, summary: summaryOf(command) };
  }
  const file = /^(Create|Edit|Overwrite|Write|Read) file$/i.exec(header)?.[1];
  if (file) {
    const path = rest[0] ?? "";
    // The question names the same file, or the dialog is not read.
    const named = path !== "" && ask.question.endsWith(`${path}?`);
    const kind = /^read$/i.test(file) ? "read" : "edit";
    return {
      kind: named ? kind : "other",
      inScope: named && inside(path, folder, folder),
      summary: summaryOf(`${file} ${path}`),
    };
  }
  return {
    kind: "other",
    inScope: false,
    summary: summaryOf([header, ...rest.slice(0, 1)].join(": ")),
  };
}
