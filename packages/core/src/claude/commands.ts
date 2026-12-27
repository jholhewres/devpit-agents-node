import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
export function killRun(proc: { pid: number; kill(): void }): void {
  try {
    if (process.platform === "win32") return void proc.kill();
    process.kill(-proc.pid, "SIGTERM");
  } catch {
    proc.kill();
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

/** Why a command cannot be one, or how the shell is given it. Its name is never quoted: an alias would be lost. */
function wordOf({ command, args = [] }: ClaudeCommand, home: string): string | undefined {
  const path = command.replace(/^~(?=\/)/, home);
  const word = isAbsolute(path)
    ? quoted(path)
    : /^[A-Za-z0-9_][\w.+-]*$/.test(command)
      ? command
      : undefined;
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
unset DEVPIT_SHIM DEVPIT_PROBE DEVPIT_PROBE_NAMES DEVPIT_ALONE CLAUDE_CODE_SANDBOXED CDPATH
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
  if [ -e "$probe" ]; then : > "$probe.again"; exit ${SEEN}; fi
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
  exit ${SEEN}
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
 * Runs the command in the person's shell, as a terminal would. What the shell says as it
 * opens goes nowhere; what is asked of Claude Code goes as arguments, never as shell text.
 */
function runner(word: string, shell: string, shimDir: string): string {
  const text = [
    // Tracing left on would write what the command sets, a key among it.
    "set +mxv 2>/dev/null",
    "trap - TERM",
    'export PATH="$DEVPIT_SHIM:$PATH"',
    `eval ${quoted(`${word} "${FROM}$#" "$@" ${TO}`)} <&3 >&4 2>&5 3<&- 4>&- 5>&-`,
  ].join("; ");
  // A Mac's terminals open a login shell; Linux's do not.
  const flags = process.platform === "darwin" ? "-lic" : "-ic";
  return `#!/bin/sh
# Written by devpit Agents.
unset DEVPIT_ALONE ${ACCOUNT_VAR} CLAUDE_CONFIG_DIR ANTHROPIC_CONFIG_DIR
DEVPIT_SHIM=${quoted(shimDir)}; export DEVPIT_SHIM
# Of \`claude auth status\` and the like, the words the command adds are no part.
last=; for arg; do before=$last; last=$arg; done
case "\${1-}:$before $last" in -*:"mcp list") DEVPIT_ALONE=1;; -*) ;; *) DEVPIT_ALONE=1;; esac
[ -z "\${DEVPIT_ALONE-}" ] || export DEVPIT_ALONE
exec 3<&0 4>&1 5>&2
exec ${quoted(shell)} ${flags} ${quoted(text)} devpit "$@" </dev/null >/dev/null 2>/dev/null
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
  const { command, args = [], dir } = account;
  const mark = createHash("sha256")
    .update(JSON.stringify([command, args, dir]))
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
  const word = wordOf(account, env.HOME || homedir());
  const shell = shellOf(env);
  if (process.platform === "win32" || !word || !shell) return undefined;
  return putRunner(dirname(commandProgram(home, name, account)), word, shell, account.dir, real);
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
  | { ok: true; dir: string; skips: boolean }
  /** `option` is the one of Claude Code's that cannot go along. */
  | { ok: false; why: CommandTrouble; option?: string };

/**
 * Whether the command is a file somebody else may change: another account, or an agent, in a
 * folder it edits unasked. Where the person opened the whole computer, that is their choice.
 */
export async function fileTrouble(
  home: string,
  env: Env,
  { command }: ClaudeCommand,
): Promise<"others" | "agents" | undefined> {
  // The one the node runs anyway.
  if (command === "claude") return undefined;
  const own = env.HOME || homedir();
  const named = command.replace(/^~(?=\/)/, own);
  const path = isAbsolute(named) ? named : Bun.which(named, { PATH: env.PATH ?? "" });
  const real = path ? tryCanonical(path) : undefined;
  if (!path || !real) return undefined;
  try {
    await ownEntry(path);
  } catch {
    return "others";
  }
  const list = new AllowList(nodePaths(home).allowlist, home, own);
  await list.load();
  return !list.free && list.check(dirname(real)).ok ? "agents" : undefined;
}

/** Has the program say what it would open, and opens nothing. */
async function ask(run: string, env: Env, exec: Exec, timeoutMs: number, names: boolean) {
  const at = await mkdtemp(join(await privateDir(dirname(run)), ".said-"));
  try {
    const said = join(at, "said");
    const args = ["-p", "two words", "", 'it\'s "$HOME" *', "last"];
    const ran = await exec([run, ...args], {
      env: { ...childEnv(env), DEVPIT_PROBE: said, ...(names ? { DEVPIT_PROBE_NAMES: "1" } : {}) },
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
    if (ran?.code !== SEEN || existsSync(`${said}.again`)) return no("last");
    // It would stand in the way of Claude Code's answer, and may be a key.
    if (ran.stdout.trim() || ran.stderr.trim()) return no("says");
    return { ok: true, dir: resolve(dir), skips: skips === "1", set } as const;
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
  command: ClaudeCommand,
  { exec = defaultExec, timeoutMs = PROBE_MS }: { exec?: Exec; timeoutMs?: number } = {},
): Promise<Probed> {
  if (process.platform === "win32") return { ok: false, why: "windows" };
  const word = wordOf(command, env.HOME || homedir());
  if (!word) return { ok: false, why: "command" };
  const shell = shellOf(env);
  if (!shell) return { ok: false, why: "shell" };
  const trouble = await fileTrouble(home, env, command);
  if (trouble) return { ok: false, why: trouble };
  const at = await mkdtemp(join(await privateDir(programsOf(home)), ".probe-"));
  try {
    const found = await ask(putRunner(at, word, shell), env, exec, timeoutMs, false);
    return found.ok ? { ok: true, dir: found.dir, skips: found.skips } : found;
  } finally {
    await rm(at, { recursive: true, force: true });
  }
}

/**
 * What the account's command sets of where requests go, and which keys, by name alone:
 * a session holds them against its project's settings. Kept by nobody but the session.
 */
export async function setByCommand(
  env: Env,
  { exec = defaultExec, timeoutMs = PROBE_MS }: { exec?: Exec; timeoutMs?: number } = {},
): Promise<Env> {
  const run = env[ACCOUNT_VAR];
  if (!run) return {};
  const found = await ask(run, env, exec, timeoutMs, true);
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
