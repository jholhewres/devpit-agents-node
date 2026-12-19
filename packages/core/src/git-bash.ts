import { dirname } from "node:path";
import { WITH_HOOKS } from "./claude/with-hooks.ts";
import { windows } from "./windows/path.ts";
import { isFile, onlyOurs, onPath, variable } from "./windows/programs.ts";

export const GIT_MISSING =
  "Git for Windows is not installed on this computer, and sessions need its Bash. Install it from https://git-scm.com/downloads/win and try again.";

type Env = Record<string, string | undefined>;

/** Where Git for Windows may be: as its operator says, as `git` on `PATH` tells, and where it installs itself. */
function places(env: Env): string[] {
  const named = variable(env, "CLAUDE_CODE_GIT_BASH_PATH");
  const gits = onPath("git.exe", env).filter(isFile);
  const inside = (name: string, rest: string) => {
    const base = variable(env, name);
    return base ? [`${base}\\${rest}`] : [];
  };
  return [
    // `<git>\bin\bash.exe` or `<git>\usr\bin\bash.exe`; `<git>\cmd\git.exe` or `<git>\mingw64\bin\git.exe`.
    ...[named, ...gits].flatMap((file) =>
      file ? [dirname(dirname(file)), dirname(dirname(dirname(file)))] : [],
    ),
    ...inside("ProgramFiles", "Git"),
    ...inside("ProgramW6432", "Git"),
    ...inside("LOCALAPPDATA", "Programs\\Git"),
    ...inside("USERPROFILE", "scoop\\apps\\git\\current"),
  ].filter((dir) => /^[A-Za-z]:[\\/]./.test(dir));
}

/**
 * The Bash of Git for Windows and its git, or what to tell the operator. Only a
 * whole installation counts: `bash.exe` alone may be that of WSL, which sees
 * other paths than the guard does.
 */
export function gitBash(
  env: Env = process.env,
): { path: string; git: string } | { missing: string; refused?: string } {
  let refused: string | undefined;
  for (const dir of places(env)) {
    const path = `${dir}\\bin\\bash.exe`;
    const git = `${dir}\\cmd\\git.exe`;
    const library = `${dir}\\usr\\bin\\msys-2.0.dll`;
    if (![path, git, library].every(isFile)) continue;
    // Those two only start the programs of these folders.
    const inner = ["usr\\bin\\bash.exe", "mingw64\\bin\\git.exe", "clangarm64\\bin\\git.exe"]
      .map((rest) => `${dir}\\${rest}`)
      .filter(isFile);
    if ([path, git, library, ...inner].every(onlyOurs)) return { path, git };
    refused ??= dir;
  }
  if (refused)
    return {
      missing: `Git for Windows was found in ${refused}, but other accounts of this computer can change it there, so it is not used. Install it in Program Files or for your own account: https://git-scm.com/downloads/win`,
      refused,
    };
  return { missing: GIT_MISSING };
}

/** Named by the operator or a parent process, these would have the CLI run another shell than the guard reads. */
const SHELLS = new Set<string>([
  "CLAUDE_CODE_SHELL",
  "CLAUDE_CODE_GIT_BASH_PATH",
  "CLAUDE_CODE_USE_POWERSHELL_TOOL",
  "NODEFAULTCURRENTDIRECTORYINEXEPATH",
  "BASH_ENV",
  "CDPATH",
  // Set again after: in another case each would be there twice.
  ...Object.keys(WITH_HOOKS),
]);

/**
 * What every CLI on Windows runs with: Bash from Git for Windows, no PowerShell
 * tool, and no program taken from the working folder by its name alone.
 */
export function shellEnv(env: Env = process.env): Record<string, string> {
  const found = gitBash(env);
  return {
    ...("path" in found ? { CLAUDE_CODE_GIT_BASH_PATH: found.path } : {}),
    // Empty is none: in a settings file it takes the place of one set there.
    CLAUDE_CODE_SHELL: "",
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "0",
    NoDefaultCurrentDirectoryInExePath: "1",
  };
}

/** An environment made ready for a CLI on Windows. */
export function windowsEnv(env: Record<string, string>): Record<string, string> {
  const kept = Object.entries(env).filter(([key]) => !SHELLS.has(key.toUpperCase()));
  // Windows calls it `Path`; what reads it here asks for `PATH`.
  const named = kept.map(([key, value]) => [key.toUpperCase() === "PATH" ? "PATH" : key, value]);
  return { ...Object.fromEntries(named), ...shellEnv(env) };
}

/**
 * The guard's command as Claude Code runs it. Only an exit of 2 blocks the call
 * there: on Windows a guard that is not there, fails or takes too long must not
 * let it by. By its full path, as Windows has another `timeout`. A Bash that
 * does not start at all is past what this can hold.
 */
export const guarded = (command: string, seconds = 45, on = windows): string =>
  on ? `/usr/bin/timeout -k 5 ${seconds} ${command} || exit 2` : command;
