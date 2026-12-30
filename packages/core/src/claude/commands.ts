import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { AllowList } from "../allowlist.ts";
import { tryCanonical } from "../canonical.ts";
import { ProfileUnavailable } from "../engine.ts";
import { childEnv } from "../env.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { ownEntry, privateDir } from "../files.ts";
import { nodePaths } from "../paths.ts";
import { claudeConfigDir } from "./config-dir.ts";
import { ADDRESS, ALIKE, NAMES } from "./project-account.ts";

type Env = Record<string, string | undefined>;

/**
 * An account whose Claude Code is opened by a command of the person's: a function
 * or alias of their shell, a script or a program. What it does is never read. The
 * node runs it in their shell, and stands where it calls `claude` (the shim below):
 * there it sees which folder it uses, that the arguments came whole, and no more.
 */
export type ClaudeCommand = {
  command: string;
  args?: string[] | undefined;
  /** The file its name was found to be, in the person's shell; none for a function or an alias. */
  file?: string | undefined;
  /** It asks for no permission by itself, which is left out: the level is the node's. */
  skips?: boolean | undefined;
};

/** A command and the folder it was seen to use. */
export type CommandAccount = ClaudeCommand & { dir: string };

/** The program that opens the command account a run is of: it runs in place of Claude Code. */
export const ACCOUNT_VAR = "DEVPIT_ACCOUNT_PROGRAM";
/** What runs as Claude Code in `env`: `bin`, or what opens the account a command of the person's does. */
export const programIn = (env: Env | undefined, bin: string): string => env?.[ACCOUNT_VAR] || bin;

/** Ends a run whole: with a command account, a shell is between it and Claude Code. */
export function killRun(
  proc: { pid: number; kill(signal?: "SIGTERM" | "SIGKILL"): void },
  signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
): void {
  try {
    if (process.platform === "win32") return void proc.kill();
    process.kill(-proc.pid, signal);
  } catch {
    proc.kill(signal);
  }
}

const FROM = "--devpit-from=";
const TO = "--devpit-to";
/** How the shim says that it is not to be used so. */
const NOT_WHOLE = 96;
const MOVED = 97;
/** How it ends when it only looked: a command that ends otherwise hides how Claude Code did. */
const SEEN = 83;
const PROBE_MS = 45_000;

const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The shell that knows the person's functions: the one of their account. */
export function shellOf(env: Env): string | undefined {
  let own: string | null = null;
  try {
    own = userInfo().shell;
  } catch {
    // An account the system does not list.
  }
  return [env.SHELL, own].find(
    (path): path is string =>
      !!path && isAbsolute(path) && /^(?:zsh|bash)$/.test(basename(path)) && existsSync(path),
  );
}

const RUNS_ANOTHER = new Set(
  "bash builtin command dash doas env eval exec ionice nice nohup setsid sh stdbuf sudo time timeout xargs zsh".split(
    " ",
  ),
);

/** Why a command cannot be one, or how the shell is given it. Its name is never quoted: an alias would be lost. */
function wordOf({ command, args = [], file }: ClaudeCommand, home: string): string | undefined {
  // Run as the file it was, so that another of its name does not take its place.
  const path = file ?? command.replace(/^~(?=\/)/, home);
  const word = isAbsolute(path)
    ? quoted(path)
    : /^[A-Za-z0-9_][\w.+-]*$/.test(command)
      ? command
      : undefined;
  // It would run what its arguments name, which only a file's whole path says for sure.
  const name = basename(path);
  const at = name === "env" ? args.findIndex((arg) => !/^\w+=/.test(arg)) : 0;
  const runs = args[at] ?? "";
  if (RUNS_ANOTHER.has(name) && !(isAbsolute(runs) && existsSync(runs))) {
    // `env NAME=value claude`: that one the shim answers.
    if (name !== "env" || runs !== "claude") return undefined;
  }
  if (!word || [command, ...args].some((part) => /\p{Cc}/u.test(part))) return undefined;
  return [word, ...args.map(quoted)].join(" ");
}

/**
 * Stands for `claude` while the person's command runs. POSIX sh, as it is all a computer has
 * for sure. The node's own arguments are between two marks; of the command's, only those that
 * change nothing of what a run may do go along. Folders are compared by where they are.
 */
const shim = (dir: string | undefined, real: string | undefined) => `#!/bin/sh
# Written by devpit Agents.
own=$DEVPIT_SHIM; probe=$DEVPIT_PROBE; names=$DEVPIT_PROBE_NAMES; alone=$DEVPIT_ALONE
ends=\${DEVPIT_PROBE_ENDS:-${SEEN}}
unset DEVPIT_PROBE_ENDS DEVPIT_COUNT DEVPIT_SHIM DEVPIT_PROBE DEVPIT_PROBE_NAMES DEVPIT_ALONE CLAUDE_CODE_SANDBOXED CDPATH
case ":$PATH:" in *":$own:"*) PATH=":$PATH:"; PATH="\${PATH%%":$own:"*}:\${PATH#*":$own:"}"; PATH="\${PATH#:}"; PATH="\${PATH%:}";; esac
export PATH
dir=\${CLAUDE_CONFIG_DIR:-$HOME/.claude}
place() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "$1"; }
left=$#; whole=; skips=; other=; more=
while [ "$left" -gt 0 ]; do
  arg=$1; shift; left=$((left - 1))
  if [ -z "$whole" ]; then
    case "$arg" in
      ${FROM}*)
        count=\${arg#${FROM}}
        while [ "$count" -gt 0 ] && [ "$left" -gt 0 ]; do
          set -- "$@" "$1"; shift; left=$((left - 1)); count=$((count - 1))
        done
        [ "$count" = 0 ] && [ "$left" -gt 0 ] && [ "$1" = "${TO}" ] && { shift; left=$((left - 1)); whole=1; }
        more=; continue;;
    esac
  fi
  case "$more" in
    keep) more=; [ -n "$alone" ] || set -- "$@" "$arg"; continue;;
    drop) more=; continue;;
    list) case "$arg" in -*) more=;; *) continue;; esac;;
  esac
  case "$arg" in
    --dangerously-skip-permissions|--allow-dangerously-skip-permissions) skips=1; continue;;
    --permission-mode=*) skips=1; continue;;
    --permission-mode) skips=1; more=drop; continue;;
    --allowedTools|--allowed-tools|--allowedTools=*|--allowed-tools=*) skips=1; more=list; continue;;
    --setting-sources=*) continue;;
    --setting-sources) more=drop; continue;;
    --model|--effort|--fallback-model) more=keep;;
    --model=*|--effort=*|--fallback-model=*|--verbose) ;;
    -c|--continue|-r|--resume|--resume=*|--session-id|--session-id=*) other=\${other:-conversation};;
    --settings|--settings=*) other=\${other:-settings};;
    --*) other=\${other:-\${arg%%=*}};;
    *) other=\${other:-more};;
  esac
  [ -n "$alone" ] || set -- "$@" "$arg"
done
case "$dir" in /*) ;; *) other=\${other:-relative};; esac
if [ -n "$probe" ]; then
  if [ -e "$probe" ]; then : > "$probe.again"; exit "$ends"; fi
  {
    printf '%s\\0' "\${whole:-0}" "\${skips:-0}" "\${other:-none}" "$dir"
    # An address is told, as it is held against a project's; of the rest, only that it is set.
    if [ -n "$names" ]; then
      for name in ${ADDRESS.join(" ")}; do
        eval "value=\\\${$name-}"; [ -z "$value" ] || printf '%s\\0' "$name=$value"
      done
      awk 'BEGIN { for (name in ENVIRON) if (ENVIRON[name] != "" && name ~ /^(ANTHROPIC|AWS|CLAUDE)_/) printf "%s=set%c", name, 0 }'
    fi
  } > "$probe"
  exit "$ends"
fi
if [ -z "$whole" ] || [ -n "$other" ]; then
  echo "devpit Agents: this account's command is not as it was tested. Test it in the app." >&2; exit ${NOT_WHOLE}
fi
if [ "$(place "$dir")" != "$(place ${quoted(dir ?? "")})" ]; then
  echo "devpit Agents: this account's command uses another folder now. Test it again in the app." >&2; exit ${MOVED}
fi
exec ${real ? quoted(real) : "claude"} "$@"
`;

/**
 * Only a function or an alias is run by its name. Of a file nobody looked at that file: asked to
 * look, it says which it is, and runs nothing.
 */
const lookAt = (name: string, shell: string) =>
  !/^\w/.test(name) || name === "claude"
    ? []
    : [
        `case "$(${basename(shell) === "zsh" ? "builtin whence -w" : "builtin type -t"} ${name})" in *function|*alias) ;; *none|"") exit 127;; *) [ -n "\${DEVPIT_LOOK-}" ] && command -v ${name} >"$DEVPIT_LOOK" || echo "devpit Agents: this account's command is not as it was tested. Test it in the app." >&5; exit ${NOT_WHOLE};; esac`,
        '[ -z "${DEVPIT_LOOK-}" ] || exit 0',
      ];

/** The files a bash reads at login, in its order. */
const AT_LOGIN =
  '[ ! -r /etc/profile ] || . /etc/profile; for f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do [ -r "$f" ] && { . "$f"; break; }; done; unset f';

/**
 * How a terminal opens the shell. A Mac's open a login one; Linux's do not. A login bash there
 * closes the files passed to it: it is opened as another, and reads what one at login does.
 */
const opening = (shell: string): string[] =>
  process.platform !== "darwin"
    ? ["-ic"]
    : basename(shell) === "zsh"
      ? ["-lic"]
      : ["--norc", "-ic"];

/** How the shell says that it knows the name. */
const KNOWN = 84;

/**
 * Whether the person has a command of their own by this name: a function or an alias of their
 * shell, or a program in their home. It is looked up, never run.
 */
export async function hasCommand(
  env: Env,
  name: string,
  { exec = defaultExec, timeoutMs = PROBE_MS }: Asking = {},
): Promise<boolean> {
  const shell = shellOf(env);
  if (process.platform === "win32" || !shell || !/^[A-Za-z0-9_][\w.+-]*$/.test(name)) return false;
  const zsh = basename(shell) === "zsh";
  const text = [
    ...(process.platform === "darwin" && !zsh ? [AT_LOGIN] : []),
    "set +mxv 2>/dev/null",
    `case "$(${zsh ? "builtin whence -w" : "builtin type -t"} "$1")" in *function|*alias) exit ${KNOWN};; *command|*hashed|*file) case "$(command -v "$1")" in "$HOME"/*) exit ${KNOWN};; esac;; esac`,
    "exit 0",
  ].join("; ");
  const ran = await exec([shell, ...opening(shell), text, "devpit", name], {
    env: childEnv(env),
    timeoutMs,
  }).catch(() => undefined);
  return ran?.code === KNOWN;
}

/**
 * Runs the command in the person's shell, as a terminal would. What the shell says as it
 * opens goes nowhere; what is asked of Claude Code goes as arguments, never as shell text.
 */
function runner(word: string, shell: string, shimDir: string): string {
  const zsh = basename(shell) === "zsh";
  const text = [
    ...(process.platform === "darwin" && !zsh ? [AT_LOGIN] : []),
    // Tracing left on would write what the command sets, a key among it.
    "set +mxv 2>/dev/null",
    "trap - TERM",
    'export PATH="$DEVPIT_SHIM:$PATH"',
    ...lookAt(word.split(" ", 1)[0] ?? "", shell),
    // The person's files may have put other arguments in place of the node's: the count and the
    // last mark are from before them, and the shim takes no other.
    `eval ${quoted(`${word} "${FROM}$DEVPIT_COUNT" "$@"`)} <&3 >&4 2>&5 3<&- 4>&- 5>&-`,
  ].join("; ");
  const flags = opening(shell).join(" ");
  return `#!/bin/sh
# Written by devpit Agents.
unset DEVPIT_ALONE ${ACCOUNT_VAR} CLAUDE_CONFIG_DIR ANTHROPIC_CONFIG_DIR
DEVPIT_SHIM=${quoted(shimDir)}; DEVPIT_COUNT=$#; export DEVPIT_SHIM DEVPIT_COUNT
# Of \`claude auth status\` and the like, the words the command adds are no part.
last=; for arg; do before=$last; last=$arg; done
case "\${1-}:$before $last" in -*:"mcp list") DEVPIT_ALONE=1;; -*) ;; *) DEVPIT_ALONE=1;; esac
[ -z "\${DEVPIT_ALONE-}" ] || export DEVPIT_ALONE
exec 3<&0 4>&1 5>&2
exec ${quoted(shell)} ${flags} ${quoted(text)} devpit "$@" ${TO} </dev/null >/dev/null 2>/dev/null
`;
}

/** A program of the node's own, put in place whole; written again only when it changed. */
function putProgram(path: string, text: string): void {
  try {
    if (readFileSync(path, "utf8") === text) return;
  } catch {
    // Not there yet.
  }
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const next = `${path}.${process.pid}.tmp`;
  writeFileSync(next, text, { mode: 0o700 });
  chmodSync(next, 0o700);
  renameSync(next, path);
}

const programsOf = (home: string) => join(home, "commands");
/**
 * The program that opens the command account `name`: another one once its command or folder
 * changes, so that what runs with the one before never opens as the new one.
 */
export function commandProgram(home: string, name: string, account: CommandAccount): string {
  const { command, args = [], dir, file } = account;
  const mark = createHash("sha256")
    .update(JSON.stringify([command, args, dir, file]))
    .digest("hex");
  return join(programsOf(home), name, mark.slice(0, 16), "run");
}

function putRunner(at: string, word: string, shell: string, dir?: string, real?: string): string {
  const shimDir = join(at, "bin");
  putProgram(join(shimDir, "claude"), shim(dir, real));
  const run = join(at, "run");
  putProgram(run, runner(word, shell, shimDir));
  return run;
}

/** Writes the program that opens a command account; undefined where it cannot be opened. */
export function putCommand(
  home: string,
  env: Env,
  name: string,
  account: CommandAccount,
  real: string | undefined,
): string | undefined {
  const at = dirname(commandProgram(home, name, account));
  // Its file moved and its name was looked up again since: what was found stays.
  const before = gone(account) ? opensAt(at)?.account : undefined;
  const now = before && !gone(before) ? { ...account, file: before.file } : account;
  const word = wordOf(now, env.HOME || homedir());
  const shell = shellOf(env);
  if (process.platform === "win32" || !word || !shell) return undefined;
  return putOpens(at, { home, account: now, real }, word, shell);
}

const OPENS = "opens.json";
/** What a program opens, for `checkProgram` to look at before each run. */
type Opens = { home: string; account: CommandAccount; real?: string | undefined };

function opensAt(at: string): Opens | undefined {
  try {
    return JSON.parse(readFileSync(join(at, OPENS), "utf8"));
  } catch {
    return undefined;
  }
}

function putOpens(at: string, opens: Opens, word: string, shell: string): string {
  putProgram(join(at, OPENS), JSON.stringify(opens));
  return putRunner(at, word, shell, opens.account.dir, opens.real);
}

/** The file its name was is no longer there: a version manager moves them. */
const gone = ({ file }: ClaudeCommand) => !!file && !existsSync(file);

/**
 * Refuses a run whose command is by now a file somebody else may change. Asked before each,
 * the default account's too, which is in the node's environment since it started.
 */
export async function checkProgram(env: Env | undefined, asking: Asking = {}): Promise<void> {
  const run = env?.[ACCOUNT_VAR];
  if (!env || !run) return;
  const at = dirname(run);
  const opens = opensAt(at);
  if (!opens)
    throw new ProfileUnavailable(
      "This account's command is not in place. Test it on this computer.",
    );
  let trouble = await fileTrouble(opens.home, env, opens.account);
  if (gone(opens.account)) {
    // Looked for by its name again, and held to all it was when it was saved.
    const found = await probeCommand(opens.home, env, opens.account, asking);
    const account = { ...opens.account, file: found.ok ? found.file : undefined };
    const word = wordOf(account, env.HOME || homedir());
    const shell = shellOf(env);
    if (!found.ok && (found.why === "agents" || found.why === "others")) trouble = found.why;
    else if (!found.ok || found.dir !== opens.account.dir || !word || !shell)
      throw new ProfileUnavailable(
        "This account's command is no longer where it was. Test the account on this computer.",
      );
    else putOpens(at, { ...opens, account }, word, shell);
  }
  if (trouble)
    throw new ProfileUnavailable(
      "This account's command is a file that agents or other accounts may change. Move it, and save the account again on this computer.",
    );
}

export type CommandTrouble =
  | "windows"
  | "shell"
  | "command"
  | "slow"
  | "missing"
  | "path"
  | "whole"
  | "settings"
  | "conversation"
  | "relative"
  | "option"
  | "last"
  | "says"
  | "others"
  | "agents";
export type Probed =
  | { ok: true; dir: string; skips: boolean; file?: string }
  /** `option` is the one of Claude Code's that cannot go along. */
  | { ok: false; why: CommandTrouble; option?: string };

/** Every place a path goes through to its file: each link on the way, and where it ends. */
function linksOf(path: string): string[] {
  const all = [path];
  for (let at = path; all.length < 40; ) {
    let next: string;
    try {
      next = resolve(tryCanonical(dirname(at)) ?? dirname(at), readlinkSync(at));
    } catch {
      break;
    }
    all.push(next);
    at = next;
  }
  const real = tryCanonical(path);
  return real ? [...all, real] : all;
}

/** Whose folders Homebrew's are on a Mac. Who is in it may become root. */
const MAC_ADMINS = 80;

/**
 * Whether the command, or a file it is given, may be changed by somebody else: another account,
 * or an agent, in a folder it edits unasked. Where the person opened the whole computer, what
 * agents may change is their choice.
 */
export async function fileTrouble(
  home: string,
  env: Env,
  { command, args = [], file }: ClaudeCommand,
): Promise<"others" | "agents" | undefined> {
  const own = env.HOME || homedir();
  const named = file ?? command.replace(/^~(?=\/)/, own);
  const files = [named, ...args].filter((path) => isAbsolute(path) && existsSync(path));
  if (!files.length) return undefined;
  const list = new AllowList(nodePaths(home).allowlist, home, own);
  await list.load();
  for (const path of files) {
    try {
      await ownEntry(path, process.platform === "darwin" ? MAC_ADMINS : undefined);
    } catch {
      return "others";
    }
    if (list.free) continue;
    // A folder that opens is open with all in it, a hidden one too.
    for (const each of linksOf(path))
      for (let at = each; at !== dirname(at); at = dirname(at))
        if (list.check(at).ok) return "agents";
  }
  return undefined;
}

type Asking = { exec?: Exec; timeoutMs?: number };

/** Has the program say what it would open, and opens nothing. */
async function ask(
  run: string,
  env: Env,
  {
    exec = defaultExec,
    timeoutMs = PROBE_MS,
    names = false,
    ends = SEEN,
  }: Asking & {
    names?: boolean;
    ends?: number;
  },
) {
  const at = await mkdtemp(join(await privateDir(dirname(run)), ".said-"));
  try {
    const said = join(at, "said");
    const args = ["-p", "two words", "", 'it\'s "$HOME" *', "last"];
    const ran = await exec([run, ...args], {
      env: {
        ...childEnv(env),
        DEVPIT_PROBE: said,
        DEVPIT_PROBE_ENDS: `${ends}`,
        ...(names ? { DEVPIT_PROBE_NAMES: "1" } : {}),
      },
      cwd: at,
      timeoutMs,
    }).catch(() => undefined);
    const found = await readFile(said, "utf8").catch(() => "");
    const no = (why: CommandTrouble, option?: string) =>
      ({ ok: false, why, ...(option ? { option } : {}) }) as const;
    if (!found) return no(!ran || ran.timedOut ? "slow" : ran.code === 127 ? "missing" : "path");
    const [whole, skips, other = "", dir = "", ...set] = found.split("\0").slice(0, -1);
    if (whole !== "1") return no("whole");
    if (other === "settings" || other === "conversation" || other === "relative") return no(other);
    if (other !== "none") return no("option", other.startsWith("--") ? other : "");
    if (ran?.code !== ends || existsSync(`${said}.again`)) return no("last");
    // It would stand in the way of Claude Code's answer, and may be a key.
    if (ran.stdout.trim() || ran.stderr.trim()) return no("says");
    return { ok: true, dir: resolve(dir), skips: skips === "1", set } as const;
  } finally {
    await rm(at, { recursive: true, force: true });
  }
}

/** The file the command's name is in the person's shell, if it is one. The command does not run. */
async function fileOf(run: string, env: Env, { exec = defaultExec, timeoutMs = PROBE_MS }: Asking) {
  const at = await mkdtemp(join(await privateDir(dirname(run)), ".look-"));
  try {
    const found = join(at, "file");
    const ran = await exec([run], {
      env: { ...childEnv(env), DEVPIT_LOOK: found },
      cwd: at,
      timeoutMs,
    }).catch(() => undefined);
    if (!ran || ran.timedOut) return { slow: true } as const;
    return { file: (await readFile(found, "utf8").catch(() => "")).replace(/\n$/, "") } as const;
  } finally {
    await rm(at, { recursive: true, force: true });
  }
}

/**
 * Runs the command once with nothing asked of Claude Code, to see that it is there, that it
 * calls `claude` by its name with all it was given, and which folder it uses. It costs nothing.
 */
export async function probeCommand(
  home: string,
  env: Env,
  given: ClaudeCommand,
  asking: Asking = {},
): Promise<Probed> {
  let command = gone(given) ? { ...given, file: undefined } : given;
  if (process.platform === "win32") return { ok: false, why: "windows" };
  const word = wordOf(command, env.HOME || homedir());
  if (!word) return { ok: false, why: "command" };
  const shell = shellOf(env);
  if (!shell) return { ok: false, why: "shell" };
  const trouble = await fileTrouble(home, env, command);
  if (trouble) return { ok: false, why: trouble };
  const at = await mkdtemp(join(await privateDir(programsOf(home)), ".probe-"));
  try {
    let run = putRunner(at, word, shell);
    if (/^\w/.test(word) && command.command !== "claude") {
      // Looked at before anything of it runs, and then run as that very file.
      const { file, slow } = await fileOf(run, env, asking);
      if (slow) return { ok: false, why: "slow" };
      if (file) {
        // One found from the folder it is run in would be a project's.
        if (!isAbsolute(file)) return { ok: false, why: "agents" };
        command = { ...command, file };
        const itself = await fileTrouble(home, env, command);
        if (itself) return { ok: false, why: itself };
        run = putRunner(at, wordOf(command, env.HOME || homedir()) ?? "false", shell);
      }
    }
    const { file } = command;
    const found = await ask(run, env, asking);
    if (!found.ok) return found;
    const { dir, skips } = found;
    // Once more, as a run that ends well: something may follow only then.
    const well = await ask(run, env, { ...asking, ends: 0 });
    return well.ok ? { ok: true, dir, skips, ...(file ? { file } : {}) } : well;
  } finally {
    await rm(at, { recursive: true, force: true });
  }
}

/**
 * What the account's command sets of where requests go, and which keys, by name alone:
 * a session holds them against its project's settings. Kept by nobody but the session.
 */
export async function setByCommand(env: Env, asking: Asking = {}): Promise<Env> {
  const run = env[ACCOUNT_VAR];
  if (!run) return {};
  const found = await ask(run, env, { ...asking, names: true });
  if (!found.ok)
    throw new ProfileUnavailable(
      "This account's command did not open Claude Code. Test the account on this computer.",
    );
  if (found.dir !== claudeConfigDir(env))
    throw new ProfileUnavailable(
      "This account's command uses another folder now. Test the account again on this computer.",
    );
  // The addresses come first, and are not taken again as only set.
  return Object.fromEntries(
    found.set
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)] as const)
      .filter(([name]) => NAMES.has(name) || ALIKE.test(name))
      .reverse(),
  );
}
