import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { ProfileUnavailable } from "../engine.ts";
import { childEnv } from "../env.ts";
import { exec as defaultExec, type Exec } from "../exec.ts";
import { privateDir } from "../files.ts";
import { claudeConfigDir } from "./config-dir.ts";
import { ADDRESS, ASKED, SECRET } from "./project-account.ts";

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
 * Stands for `claude` while the person's command runs. POSIX sh, as it is all a computer
 * has for sure. `$1` on is what the command gave: the node's own arguments are between two marks.
 */
const shim = (dir: string | undefined, real: string | undefined) => `#!/bin/sh
# Written by devpit Agents.
own=$DEVPIT_SHIM; probe=$DEVPIT_PROBE; names=$DEVPIT_PROBE_NAMES; alone=$DEVPIT_ALONE
unset DEVPIT_SHIM DEVPIT_PROBE DEVPIT_PROBE_NAMES DEVPIT_ALONE CLAUDE_CODE_SANDBOXED
case ":$PATH:" in *":$own:"*) PATH=":$PATH:"; PATH="\${PATH%%":$own:"*}:\${PATH#*":$own:"}"; PATH="\${PATH#:}"; PATH="\${PATH%:}";; esac
export PATH
dir=\${CLAUDE_CONFIG_DIR:-$HOME/.claude}; dir=\${dir%/}
left=$#; whole=; skips=; other=; more=
while [ "$left" -gt 0 ]; do
  arg=$1; shift; left=$((left - 1))
  case "$arg" in
    ${FROM}*)
      count=\${arg#${FROM}}
      while [ "$count" -gt 0 ] && [ "$left" -gt 0 ]; do
        set -- "$@" "$1"; shift; left=$((left - 1)); count=$((count - 1))
      done
      [ "$count" = 0 ] && [ "$left" -gt 0 ] && [ "$1" = "${TO}" ] && { shift; left=$((left - 1)); whole=1; }
      more=; continue;;
  esac
  # Of what the command adds, nothing says what a session may do, nor which settings it has.
  if [ -n "$more" ]; then
    case "$arg" in -*) more=;; *) [ "$more" = one ] && more=; continue;; esac
  fi
  case "$arg" in
    --dangerously-skip-permissions|--allow-dangerously-skip-permissions) skips=1; continue;;
    --permission-mode=*|--allowedTools=*|--allowed-tools=*) skips=1; continue;;
    --permission-mode) skips=1; more=one; continue;;
    --allowedTools|--allowed-tools) skips=1; more=all; continue;;
    --setting-sources=*) continue;;
    --setting-sources) more=one; continue;;
    --settings|--settings=*) other=settings;;
    -c|--continue|-r|--resume|--resume=*|--session-id|--session-id=*) other=conversation;;
  esac
  [ -n "$alone" ] || set -- "$@" "$arg"
done
if [ -n "$probe" ]; then
  {
    printf '%s\\0' "\${whole:-0}" "\${skips:-0}" "\${other:-none}" "$dir"
    # An address is told, as it is held against a project's; of a key, only that there is one.
    if [ -n "$names" ]; then
      for name in ${ADDRESS.join(" ")}; do
        eval "value=\\\${$name-}"; [ -z "$value" ] || printf '%s\\0' "$name=$value"
      done
      for name in ${[...SECRET, ASKED].join(" ")}; do
        eval "value=\\\${$name:+set}"; [ -z "$value" ] || printf '%s\\0' "$name=$value"
      done
    fi
  } > "$probe"
  exit 0
fi
if [ -z "$whole" ] || [ -n "$other" ]; then
  echo "devpit Agents: this account's command does not pass on what it is given. Test it in the app." >&2; exit ${NOT_WHOLE}
fi
if [ "$dir" != ${quoted(dir ?? "")} ]; then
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
    "set +m 2>/dev/null",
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
/** The program that opens the command account `name`. */
export const commandProgram = (home: string, name: string) => join(programsOf(home), name, "run");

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
  { dir, ...command }: ClaudeCommand & { dir: string },
  real: string | undefined,
): string | undefined {
  const word = wordOf(command, env.HOME || homedir());
  const shell = shellOf(env);
  if (process.platform === "win32" || !word || !shell) return undefined;
  return putRunner(join(programsOf(home), name), word, shell, dir, real);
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
  | "conversation";
export type Probed = { ok: true; dir: string; skips: boolean } | { ok: false; why: CommandTrouble };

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
    if (!found)
      return {
        ok: false as const,
        why: !ran || ran.timedOut ? "slow" : ran.code === 127 ? "missing" : "path",
      } as const;
    const [whole, skips, other, dir = "", ...set] = found.split("\0").slice(0, -1);
    if (whole !== "1") return { ok: false, why: "whole" } as const;
    if (other === "settings" || other === "conversation") return { ok: false, why: other } as const;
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
  return Object.fromEntries(
    found.set.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}
