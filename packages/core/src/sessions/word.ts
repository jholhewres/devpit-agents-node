import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { relative } from "node:path";
import type { AskAction } from "@devpit/protocol";
import { from, namesIn, tryCanonical } from "../canonical.ts";
import { windows } from "../windows/path.ts";
import { inside, isSecret, readsInside, repositoryOf, showsSecret, words } from "./guard.ts";
import type { Scan } from "./secret-names.ts";

/** The system's own state and settings, a process's secrets and passwords among them. */
const SYSTEM = windows
  ? /^[A-Z]:\/(?:Windows(?:\.[^/]*)?|Program Files[^/]*|ProgramData|Recovery|PerfLogs|\$[^/]*|System Volume Information)(?:\/|$)/i
  : /^\/(?:private\/)?(?:proc|sys|dev|run|etc|root)(?:\/|$)/i;
/** Tells names, never what is in a file. */
const LISTS = new Set(["ls", "stat", "file", "du", "find", "tree"]);
/** Reads the files it is given. */
const SHOWS = new Set(["cat", "head", "tail", "wc", "grep"]);

const dotted = (path: string) => namesIn(path).some((part) => /^\.(?!\.?$)/.test(part));
/**
 * macOS keeps in `Library` what others keep in a hidden folder, and Windows in
 * `AppData`; a project's own may have that name.
 */
const KEPT = windows ? /^(?:library|appdata)$/i : /^library$/i;
const hidden = (path: string) => dotted(path) || namesIn(path).some((part) => KEPT.test(part));

/** A macOS `Library`, the system's or a person's: what is written there may run at the next login. */
const LIBRARY = /^(?:\/Users\/[^/]+)?\/Library(?:\/(?!(?:Mobile Documents|CloudStorage)\/)|$)/i;
const inLibrary = (real: string) => {
  if (windows) return namesIn(real).some((part) => /^appdata$/i.test(part));
  const home = homedir();
  return (
    LIBRARY.test(real) || (real.startsWith(`${home}/`) && LIBRARY.test(real.slice(home.length)))
  );
};

/** A plain file outside the folder, in no hidden folder: those keep logins under any name. */
function readable(path: string, cwd: string): boolean {
  const real = tryCanonical(from(cwd, path));
  return (
    real !== undefined &&
    inside(path, cwd, "/") &&
    !SYSTEM.test(real) &&
    !hidden(real) &&
    !isSecret(path, cwd) &&
    (lstatSync(real, { throwIfNoEntry: false })?.isFile() ?? false)
  );
}

/**
 * A file of the folder an edit may change: none in a hidden folder nor one
 * (`.git`, `.claude`, `.mcp.json`), which would let more than this one edit
 * happen, nor another name of some file.
 */
function editable(path: string, cwd: string, folder: string): boolean {
  const real = tryCanonical(from(cwd, path));
  const root = tryCanonical(folder);
  if (!real || !root || !inside(path, cwd, folder) || isSecret(path, cwd)) return false;
  const found = lstatSync(real, { throwIfNoEntry: false });
  return (
    !dotted(relative(root, real)) &&
    !inLibrary(real) &&
    (!found || (found.isFile() && found.nlink === 1))
  );
}

/** A file or folder `mkdir` or `touch` may make: in the folder, and none of its hidden ones. */
function makes(path: string, cwd: string, folder: string): boolean {
  const real = tryCanonical(from(cwd, path));
  const root = tryCanonical(folder);
  return (
    !!real &&
    !!root &&
    inside(path, cwd, folder) &&
    !dotted(relative(root, real)) &&
    !inLibrary(real)
  );
}

/** Tests and checks by their name alone; a script of another name may do anything. */
const TESTS =
  /^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|check|lint|typecheck)(?::(?:unit|e2e|ci|integration))?|pytest|python3? -m pytest|go (?:test|vet)|cargo (?:test|check|clippy)|make (?:test|check|lint))$/;

/** A test by its name, with nothing after it but files and folders of the session's own. */
function tests(argv: string[], cwd: string, folder: string): boolean {
  // The fewest words that name it: what follows them is given to it.
  const named = [1, 2, 3].find((count) => TESTS.test(argv.slice(0, count).join(" ")));
  if (named === undefined) return false;
  const given = argv.slice(named);
  // Another target is another program.
  if (argv[0] === "make") return given.length === 0;
  return given.every(
    (arg) =>
      (argv[0] === "go" && arg === "./...") ||
      (/^[^-:][^=:]*$/.test(arg) &&
        inside(arg, cwd, folder) &&
        lstatSync(from(cwd, arg), { throwIfNoEntry: false }) !== undefined),
  );
}

/** `git add` and `git commit` of the folder's files, with the flags known here. */
function keeps(args: string[], cwd: string, folder: string): boolean {
  const [what, ...given] = args;
  for (let i = 0; i < given.length; i++) {
    const arg = given[i] as string;
    if (what === "commit" && /^-a?m$/.test(arg)) {
      // What it says is no path.
      if (given[++i] === undefined) return false;
    } else if (arg.startsWith("-")) {
      if (!(what === "commit" ? /^-[aqs]$/ : /^-A$/).test(arg)) return false;
      // `:/` is the top of the repository, which may be above the folder.
    } else if (arg.startsWith(":") || !inside(arg, cwd, folder)) return false;
  }
  return true;
}

/** Whether a command shows only files that may be read, each word of it accounted for. */
function showsReadable(name: string, args: string[], cwd: string): boolean {
  const files: string[] = [];
  let pattern = name !== "grep";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    // What it is given, and a file's name to some programs.
    if (arg === "-") return false;
    // After the first word that is no flag some programs take it for another one.
    if ((files.length || (name === "grep" && pattern)) && arg.startsWith("-")) return false;
    if (name === "grep" && arg.startsWith("-")) {
      // None that takes a value, names a pattern or looks through folders.
      if (!/^-[cEFhHilLnovwx]+$/.test(arg)) return false;
    } else if ((name === "head" || name === "tail") && /^-[nc]$/.test(arg)) {
      if (!/^[-+]?\d+$/.test(args[++i] ?? "")) return false;
    } else if (arg.startsWith("-")) continue;
    else if (!pattern) pattern = true;
    else files.push(arg);
  }
  return files.length > 0 && files.every((path) => readable(path, cwd));
}

/** Whether a plain command is one the node knows, and may run on the operator's word. */
function known(
  command: string,
  cwd: string,
  folder: string,
  kind: AskAction["kind"],
  scan?: Scan,
): boolean {
  const argv = words(command);
  if (!argv || !inside(".", cwd, folder)) return false;
  const [name = "", ...args] = argv;
  if (kind === "test") return tests(argv, cwd, folder);
  if (name === "git")
    // One that starts above the folder takes in what lies beside it, and runs its hooks.
    return (
      repositoryOf(command, cwd, folder) !== undefined &&
      ((kind === "commit" && args[0] === "commit" && keeps(args, cwd, folder)) ||
        (kind === "other" && args[0] === "add" && keeps(args, cwd, folder)))
    );
  if (kind !== "other" && kind !== "read") return false;
  if (name === "mkdir" || name === "touch")
    return args.every((arg) =>
      arg.startsWith("-") ? name === "mkdir" && arg === "-p" : makes(arg, cwd, folder),
    );
  if (!readsInside(command, cwd, "/") || showsSecret(command, cwd, folder, scan)) return false;
  if (SHOWS.has(name)) return showsReadable(name, args, cwd);
  return (
    LISTS.has(name) &&
    args.every((arg) => {
      const real = tryCanonical(from(cwd, arg));
      return real !== undefined && !SYSTEM.test(real);
    })
  );
}

/**
 * Whether an agent may approve a call on the operator's word in the chat,
 * where they allowed that on this computer. A list of what may, never of what
 * may not: a push, a pull request, a deploy, production, a deletion, root, and
 * whatever the node does not know, are the operator's own to answer.
 */
export function mayOnWord(
  request: { tool: string; input: Record<string, string>; cwd: string },
  folder: string,
  action: AskAction,
  scan?: Scan,
): boolean {
  const { tool, input, cwd } = request;
  const path = input.file_path ?? "";
  try {
    if (tool === "Bash") return known(input.command ?? "", cwd, folder, action.kind, scan);
    if (tool === "Read") return path !== "" && readable(path, cwd);
    if (tool === "Edit" || tool === "MultiEdit" || tool === "Write")
      return path !== "" && editable(path, cwd, folder);
  } catch {
    // A file that cannot be looked at.
  }
  return false;
}
