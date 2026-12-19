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
import { type Mask, namesSecret } from "../mask.ts";
import { shape, type ToolRequest, tellCommand, visible, type Withheld } from "./action.ts";

/** What the wire takes of each. */
const MAX = { diff: 32_768, input: 16_384, description: 500, path: 4096 } as const;

/** Files of a program, in languages that write every text in quotes. */
const CODE = /\.(?:[cm]?[jt]sx?|go|rs|py|php|java|kt|swift|cs|c|cc|cpp|h|hpp|dart|scala)$/i;

export type Checkout = { branch?: string; worktree?: true };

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

/** One text and what it becomes, as a diff's lines. */
function changed(from: string, to: string): string[] {
  // A line break that only one of them ends with is a change like any other.
  const whole = [from, to].every((text) => !text || text.endsWith("\n"));
  const [was, is] = [from, to].map((text) => (whole || !text ? linesOf(text) : text.split("\n")));
  return hunk(was ?? [], is ?? []);
}

/**
 * What an edit changes, from its own arguments: the file itself is not read.
 * Nothing when it also has what another tool says its change with: one of the
 * two is not what will happen. Nor when any of it may be a secret.
 */
function diffOf(
  tool: string,
  input: Record<string, unknown>,
  clear: (text: string) => boolean,
): string | undefined {
  const told = (texts: string[]) => texts.every(clear);
  const own = Object.hasOwn(CHANGES, tool) ? (CHANGES[tool] ?? []) : [];
  const others = Object.values(CHANGES).flat();
  if (others.some((name) => Object.hasOwn(input, name) !== own.includes(name))) return undefined;
  if (tool === "Write") {
    if (typeof input.content !== "string") return undefined;
    const [content = ""] = sameEnds(input.content);
    if (!told([content])) return undefined;
    return linesOf(content)
      .map((l) => `+${l}`)
      .join("\n");
  }
  const changes = (tool === "MultiEdit" ? input.edits : [input]) as Record<string, unknown>[];
  if (!Array.isArray(changes)) return undefined;
  const hunks = changes.map((change) => {
    const { old_string: old, new_string: is } = change ?? {};
    // The CLI may take a text for a yes: only a plain no is one.
    const one = [undefined, null, false, "false"].includes(change?.replace_all as undefined);
    const every = one ? "" : " every match";
    if (typeof old !== "string" || typeof is !== "string") return undefined;
    const [from = "", to = ""] = sameEnds(old, is);
    if (!told([from, to])) return undefined;
    return [`@@${every}`, ...changed(from, to)];
  });
  if (!hunks.every((h) => h !== undefined)) return undefined;
  const drawn = hunks.flat();
  return drawn.slice(drawn[0] === "@@" ? 1 : 0).join("\n");
}

/** Whether any of a call's arguments may be a secret: all that is under a name that says so, and by its look. */
function holdsSecret(value: unknown, mask: Mask, secret = false): boolean {
  if (typeof value === "string")
    return (secret && value !== "") || mask(value, "whole") === undefined;
  if (typeof value === "number") return secret && String(value).length > 4;
  if (Array.isArray(value)) return value.some((item) => holdsSecret(item, mask, secret));
  if (!value || typeof value !== "object") return false;
  const fields = value as Record<string, unknown>;
  // `{name: "API_KEY", value: "…"}`, as lists of variables and headers are written.
  const named = [fields.name, fields.key].some((n) => typeof n === "string" && namesSecret(n));
  return Object.entries(fields).some(([key, held]) =>
    holdsSecret(held, mask, secret || namesSecret(key) || (key === "value" && named)),
  );
}

/**
 * The call a permission prompt is about, for the operator to read: its
 * invisible characters shown, each text within what the wire takes. What may
 * hold a secret is not told at all, never with a part of it hidden: that part
 * could be what the operator would refuse. `cut` then says that the change, or
 * the arguments, are to be read in the session; a command, or a path, leaves
 * no `call` to tell. `withheld` says why, either way.
 */
export function callOf(
  request: ToolRequest,
  about: { partly: boolean; why?: AskRequest["why"]; checkout: Checkout; mask: Mask },
): { call?: AskRequest; withheld?: Withheld } {
  const { tool, input, cwd, shown } = request;
  let withheld: Withheld | undefined;
  const { mask } = about;
  /** Whether all of a text may be told. */
  const clear = (text: string, code = false) => {
    if (mask(text, "whole", code) !== undefined) return true;
    withheld = "secret";
    return false;
  };
  const cut: ("diff" | "input")[] = [];
  const fit = (what: "diff" | "input", whole: string | undefined) => {
    const text = whole === undefined ? undefined : visible(whole);
    if (text === undefined || text.length > MAX[what]) cut.push(what);
    if (text === undefined && shown?.cut) withheld ??= "too_long";
    return text === undefined ? {} : { [what]: text.slice(0, MAX[what]).toWellFormed() };
  };
  const path = input.file_path ?? input.notebook_path;
  if (!clear(cwd) || (path && !clear(path))) return { withheld: "secret" };
  // Its end, which says where it leads, would be what is cut.
  if ([cwd, path ?? ""].some((each) => visible(each).length > MAX.path))
    return { withheld: "too_long" };
  const file = path ? { file: visible(path) } : {};
  const said = shown?.input?.description;
  const args = () => {
    if (!shown?.input) return undefined;
    const text = JSON.stringify(shown.input, null, 2);
    if (!holdsSecret(shown.input, mask) && clear(text)) return text;
    withheld = "secret";
    return undefined;
  };
  const call = () => {
    const is = shape(tool);
    if (is === "command") {
      const told = tellCommand(input.command ?? "", mask);
      if (told.text === undefined) withheld = told.withheld;
      return told.text ? { command: told.text } : undefined;
    }
    if (is === "read") return file;
    // Which cell, and whether it is added, replaced or deleted, is in its arguments alone.
    if (tool === "NotebookEdit") return { ...file, ...fit("input", args()) };
    if (is === "edit")
      return {
        ...file,
        ...fit(
          "diff",
          shown?.input && diffOf(tool, shown.input, (text) => clear(text, CODE.test(path ?? ""))),
        ),
      };
    return fit("input", args());
  };
  try {
    const body = call();
    if (!body) return { ...(withheld ? { withheld } : {}) };
    if (shown?.cut && !cut.length && "diff" in body) cut.push("diff");
    if (shown?.cut && !cut.length && "input" in body) cut.push("input");
    const read = askRequest.safeParse({
      tool: visible(tool),
      ...(typeof said === "string" && said.trim()
        ? { description: visible(mask(said)).slice(0, MAX.description).toWellFormed() }
        : {}),
      ...body,
      ...(cut.length ? { cut } : {}),
      ...(about.partly ? { partly: true } : {}),
      folder: visible(cwd),
      ...about.checkout,
      ...(about.why ? { why: about.why } : {}),
    });
    if (!read.success) return { withheld: withheld ?? "too_long" };
    return { call: read.data, ...(withheld ? { withheld } : {}) };
  } catch {
    // Arguments nested deeper than can be walked.
    return { withheld: "too_long" };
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
