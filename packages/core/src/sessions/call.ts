import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type AskRequest, askRequest } from "@devpit/protocol";
import { HIDDEN, type Mask, namesSecret } from "../mask.ts";
import { shape, type ToolRequest } from "./action.ts";

/** What the wire takes of each. */
const MAX = { command: 16_384, diff: 32_768, input: 16_384, description: 500, path: 4096 } as const;

export type Checkout = { branch?: string; worktree?: true };

/** A character that shows nothing, or turns the text around it, is shown as its code: what is read is what runs. */
const visible = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) =>
    c === "\n" || c === "\t" ? c : `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );

const linesOf = (text: string) => (text ? text.replace(/\n$/, "").split("\n") : []);

/** One change as lines, those both texts begin and end with left as they are. */
function hunk(from: string[], to: string[]): string[] {
  const shared = Math.min(from.length, to.length);
  let top = 0;
  while (top < shared && from[top] === to[top]) top++;
  let end = 0;
  while (end < shared - top && from.at(-1 - end) === to.at(-1 - end)) end++;
  return [
    ...from.slice(0, top).map((l) => ` ${l}`),
    ...from.slice(top, from.length - end).map((l) => `-${l}`),
    ...to.slice(top, to.length - end).map((l) => `+${l}`),
    ...from.slice(from.length - end).map((l) => ` ${l}`),
  ];
}

/** What an edit changes, from its own arguments: the file itself is not read. */
function diffOf(input: Record<string, unknown>): string | undefined {
  const text = (value: unknown) =>
    typeof value === "string" ? linesOf(value.replaceAll("\r\n", "\n")) : undefined;
  const whole = text(input.content);
  if (whole) return hunk([], whole).join("\n");
  const changes = (Array.isArray(input.edits) ? input.edits : [input]) as Record<string, unknown>[];
  const hunks = changes.map((change) => {
    const [from, to] = [text(change?.old_string), text(change?.new_string)];
    const every = change?.replace_all === true ? " every match" : "";
    return from && to ? [`@@${every}`, ...hunk(from, to)] : undefined;
  });
  if (!hunks.every((h) => h !== undefined)) return undefined;
  const drawn = hunks.flat();
  return drawn.slice(drawn[0] === "@@" ? 1 : 0).join("\n");
}

/** A call's arguments with the secrets in them hidden: all that is under a name that says so, and by its look. */
function hidden(value: unknown, mask: Mask, secret = false): unknown {
  if (typeof value === "string") return value && secret ? HIDDEN : mask(value);
  if (typeof value === "number") return secret ? HIDDEN : value;
  if (Array.isArray(value)) return value.map((item) => hidden(item, mask, secret));
  if (!value || typeof value !== "object") return value;
  const fields = value as Record<string, unknown>;
  // `{name: "API_KEY", value: "…"}`, as lists of variables and headers are written.
  const named = [fields.name, fields.key].find((n) => typeof n === "string" && namesSecret(n));
  return Object.fromEntries(
    Object.entries(fields).map(([key, held]) => [
      key,
      hidden(held, mask, secret || namesSecret(key) || (key === "value" && named !== undefined)),
    ]),
  );
}

/**
 * The call a permission prompt is about, for the operator to read: its secrets
 * hidden, its invisible characters shown, each text within what the wire
 * takes. Nothing when it cannot be told.
 */
export function callOf(
  request: ToolRequest,
  about: { partly: boolean; why?: AskRequest["why"]; checkout: Checkout; mask: Mask },
): AskRequest | undefined {
  const { tool, input, cwd, shown } = request;
  const cut: ("command" | "diff" | "input")[] = [];
  const told = (text: string, as?: "command") =>
    visible(about.mask(text.replaceAll("\r\n", "\n"), as));
  // Hidden before it is cut, so no secret is left in part.
  const fit = (what: "command" | "diff" | "input", text: string | undefined) => {
    const whole =
      text === undefined ? undefined : told(text, what === "command" ? what : undefined);
    if (whole === undefined || whole.length > MAX[what]) cut.push(what);
    return whole === undefined ? {} : { [what]: whole.slice(0, MAX[what]).toWellFormed() };
  };
  const path = input.file_path ?? input.notebook_path;
  const file = path ? { file: told(path).slice(0, MAX.path) } : {};
  const said = shown?.input?.description;
  const call = () => {
    const is = shape(tool);
    if (is === "command") return fit("command", input.command);
    if (is === "read") return file;
    const args = () => shown?.input && JSON.stringify(hidden(shown.input, about.mask), null, 2);
    // Which cell, and whether it is added, replaced or deleted, is in its arguments alone.
    if (tool === "NotebookEdit") return { ...file, ...fit("input", args()) };
    if (is === "edit") return { ...file, ...fit("diff", shown?.input && diffOf(shown.input)) };
    return fit("input", args());
  };
  try {
    const body = call();
    if (shown?.cut && !cut.length && "diff" in body) cut.push("diff");
    if (shown?.cut && !cut.length && "input" in body) cut.push("input");
    const read = askRequest.safeParse({
      tool: visible(tool),
      ...(typeof said === "string" && said.trim()
        ? { description: told(said).slice(0, MAX.description).toWellFormed() }
        : {}),
      ...body,
      ...(cut.length ? { cut } : {}),
      ...(about.partly ? { partly: true } : {}),
      folder: told(cwd).slice(0, MAX.path),
      ...about.checkout,
      ...(about.why ? { why: about.why } : {}),
    });
    return read.success ? read.data : undefined;
  } catch {
    // Arguments nested deeper than can be walked.
    return undefined;
  }
}

/** The start of a small file that git keeps; a link, a pipe or a device put in its place is not read. */
function small(path: string): string {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = constants;
  const file = openSync(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    if (!fstatSync(file).isFile()) return "";
    const bytes = Buffer.alloc(4096);
    return bytes.toString("utf8", 0, readSync(file, bytes, 0, bytes.length, 0));
  } finally {
    closeSync(file);
  }
}

/**
 * The branch checked out where a call runs, and whether that is a worktree
 * apart, from git's own files: no program runs, so nothing the repository
 * configures does. Nothing from outside the folders the node may open.
 */
export function checkoutOf(folder: string, allowed: (path: string) => boolean): Checkout {
  try {
    for (let at = folder; allowed(at); at = dirname(at)) {
      const git = join(at, ".git");
      const is = lstatSync(git, { throwIfNoEntry: false });
      if (!is && at === dirname(at)) return {};
      if (!is) continue;
      const link = is.isDirectory() ? undefined : /^gitdir: (.+)\n?$/.exec(small(git))?.[1];
      const dir = is.isDirectory() ? git : link ? resolve(at, link) : undefined;
      if (!dir) return {};
      const worktree =
        link && /\/worktrees\/[^/]+\/?$/.test(dir) ? { worktree: true as const } : {};
      // Where it leads, when a link is on the way.
      if (!allowed(dir) || !allowed(realpathSync(dir))) return worktree;
      const branch = /^ref: refs\/heads\/([^\s.][^\s\p{Cc}\p{Cf}]{0,254})\n?$/u.exec(
        small(join(dir, "HEAD")),
      )?.[1];
      return { ...worktree, ...(branch ? { branch } : {}) };
    }
  } catch {
    // Gone meanwhile, or not to be read.
  }
  return {};
}
