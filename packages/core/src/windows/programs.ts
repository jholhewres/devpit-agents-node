import { statSync } from "node:fs";
import { windows } from "./path.ts";

export const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Where git is told its hooks are when none may run. `/dev/null` is a folder of
 * the drive to git on Windows, that somebody could make; no name there has a `|`.
 */
export const NO_HOOKS = windows ? "core.hooksPath=|none" : "core.hooksPath=/dev/null";

/** A variable of an environment; on Windows its name is the same in any case. */
export function variable(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (env[name] !== undefined || !windows) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * The program a name stands for. Windows looks for it in the working folder
 * first, so a repository's own `git.exe` would run: there only an `.exe` in a
 * full folder of `PATH` counts. A `.cmd` does not, as `cmd` reads its arguments
 * again. Elsewhere the name is left to the system.
 */
export function programPath(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!windows) return name;
  if (/^[A-Za-z]:[\\/]/.test(name)) return /\.exe$/i.test(name) ? name : undefined;
  if (/[\\/:]/.test(name)) return undefined;
  const file = /\.exe$/i.test(name) ? name : `${name}.exe`;
  return (variable(env, "PATH") ?? "")
    .split(";")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => /^[A-Za-z]:[\\/]/.test(dir))
    .map((dir) => `${dir.replace(/[\\/]+$/, "")}\\${file}`)
    .find(isFile);
}
