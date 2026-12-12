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
import { shape, type ToolRequest, tellCommand, visible } from "./action.ts";

/** What the wire takes of each. */
const MAX = { diff: 32_768, input: 16_384, description: 500, path: 4096 } as const;

export type Checkout = { branch?: string; worktree?: true };

const linesOf = (text: string) => (text ? text.replace(/\n$/, "").split("\n") : []);

/**
 * One change as lines, those both texts begin and end with left as they are.
 * What is drawn as added, taken away or left is told from the texts
 * themselves; only then is each line `shown` with its secrets hidden.
 */
function hunk(from: string[], to: string[], shown: (line: string) => string): string[] {
  const shared = Math.min(from.length, to.length);
  let top = 0;
  while (top < shared && from[top] === to[top]) top++;
  let end = 0;
  while (end < shared - top && from.at(-1 - end) === to.at(-1 - end)) end++;
  return [
    ...from.slice(0, top).map((l) => ` ${shown(l)}`),
    ...from.slice(top, from.length - end).map((l) => `-${shown(l)}`),
    ...to.slice(top, to.length - end).map((l) => `+${shown(l)}`),
    ...from.slice(from.length - end).map((l) => ` ${shown(l)}`),
  ];
}

/** What each tool says its change with. */
const CHANGES: Record<string, string[]> = {
  Write: ["content"],
  Edit: ["old_string", "new_string"],
  MultiEdit: ["edits"],
};

/**
 * Texts whose lines all end as on Windows, without the sign of it. Where only
 * some do, or one of them does not say, it stays to be seen: changing it
 * changes the file.
 */
function sameEnds(...texts: string[]): string[] {
  return texts.every((text) => !text || (text.includes("\r\n") && !/(?<!\r)\n/.test(text)))
    ? texts.map((text) => text.replaceAll("\r\n", "\n"))
    : texts;
}

/**
 * One text and what it becomes, as a diff's lines with the secrets in them
 * hidden. Nothing when what is hidden could be what runs.
 */
function changed(from: string, to: string, mask: Mask): string[] | undefined {
  // A line a secret has a part in is hidden the same wherever it is: a secret of several lines is
  // found while they stand together, and not among those another line was put between.
  const says = new Map<string, string>();
  for (const text of [from, to]) {
    const told = mask(text, "file")?.split("\n");
    const lines = text.split("\n");
    if (told?.length !== lines.length) return undefined;
    for (const [i, line] of lines.entries()) {
      const said = told[i] as string;
      if (said !== line) says.set(line, (says.get(line) ?? said) === said ? said : HIDDEN);
    }
  }
  // A line break that only one of them ends with is a change like any other.
  const whole = [from, to].every((text) => !text || text.endsWith("\n"));
  const [was, is] = [from, to].map((text) => (whole || !text ? linesOf(text) : text.split("\n")));
  return hunk(was ?? [], is ?? [], (line) => says.get(line) ?? line);
}

/**
 * What an edit changes, from its own arguments, its secrets hidden: the file itself is not read.
 * Nothing when it also has what another tool says its change with: one of the
 * two is not what will happen.
 */
function diffOf(tool: string, input: Record<string, unknown>, mask: Mask): string | undefined {
  const own = Object.hasOwn(CHANGES, tool) ? (CHANGES[tool] ?? []) : [];
  const others = Object.values(CHANGES).flat();
  if (others.some((name) => Object.hasOwn(input, name) !== own.includes(name))) return undefined;
  if (tool === "Write") {
    if (typeof input.content !== "string") return undefined;
    const told = mask(sameEnds(input.content)[0] ?? "", "file");
    return (
      told &&
      linesOf(told)
        .map((l) => `+${l}`)
        .join("\n")
    );
  }
  const changes = (tool === "MultiEdit" ? input.edits : [input]) as Record<string, unknown>[];
  if (!Array.isArray(changes)) return undefined;
  const hunks = changes.map((change) => {
    const { old_string: old, new_string: is } = change ?? {};
    const every = change?.replace_all === true ? " every match" : "";
    if (typeof old !== "string" || typeof is !== "string") return undefined;
    const [from = "", to = ""] = sameEnds(old, is);
    const lines = changed(from, to, mask);
    return lines && [`@@${every}`, ...lines];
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
 * takes. Nothing when it cannot be told, or is a command that may hold a secret.
 */
export function callOf(
  request: ToolRequest,
  about: { partly: boolean; why?: AskRequest["why"]; checkout: Checkout; mask: Mask },
): AskRequest | undefined {
  const { tool, input, cwd, shown } = request;
  const cut: ("diff" | "input")[] = [];
  const told = (text: string) => visible(about.mask(text.replaceAll("\r\n", "\n")));
  // Hidden before it is cut, so no secret is left in part.
  const fit = (what: "diff" | "input", whole: string | undefined) => {
    if (whole === undefined || whole.length > MAX[what]) cut.push(what);
    return whole === undefined ? {} : { [what]: whole.slice(0, MAX[what]).toWellFormed() };
  };
  const path = input.file_path ?? input.notebook_path;
  const file = path ? { file: told(path).slice(0, MAX.path) } : {};
  const said = shown?.input?.description;
  const call = () => {
    const is = shape(tool);
    if (is === "command") {
      const { text } = tellCommand(input.command ?? "", about.mask);
      return text ? { command: text } : undefined;
    }
    if (is === "read") return file;
    const args = () =>
      shown?.input && told(JSON.stringify(hidden(shown.input, about.mask), null, 2));
    // Which cell, and whether it is added, replaced or deleted, is in its arguments alone.
    if (tool === "NotebookEdit") return { ...file, ...fit("input", args()) };
    if (is === "edit") {
      const diff = shown?.input && diffOf(tool, shown.input, about.mask);
      return { ...file, ...fit("diff", diff === undefined ? undefined : visible(diff)) };
    }
    return fit("input", args());
  };
  try {
    const body = call();
    if (!body) return undefined;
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
