import { statSync } from "node:fs";
import { foldersOn } from "../canonical.ts";
import { othersMay } from "./acl.ts";
import { windows } from "./path.ts";

export const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * Whether no other account of this Windows could have put a program there, or
 * beside it: the computer's `PATH` may have a folder that any of them writes in.
 */
export function onlyOurs(path: string): boolean {
  try {
    const { real, folders, linked } = foldersOn(path);
    const file = othersMay(real);
    if (file.own || file.change) return false;
    const last = real.slice(0, real.lastIndexOf("/"));
    for (const folder of folders) {
      const may = othersMay(folder);
      if (may.own || may.replace) return false;
      if (may.fill && (folder === last || linked.has(folder))) return false;
    }
  } catch {
    // What cannot be told is not run.
    return false;
  }
  return true;
}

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

/** Where a file would be in each full folder of Windows' `PATH`, in its order. */
export const onPath = (file: string, env: Record<string, string | undefined>): string[] =>
  (variable(env, "PATH") ?? "")
    .split(";")
    .map((dir) => dir.trim().replace(/^"(.*)"$/, "$1"))
    .filter((dir) => /^[A-Za-z]:[\\/]/.test(dir))
    .map((dir) => `${dir.replace(/[\\/]+$/, "")}\\${file}`);

/**
 * The program a name stands for. Windows looks for it in the working folder
 * first, so a repository's own `git.exe` would run: there only an `.exe` in a
 * full folder of `PATH` counts, which no other account could have put there. A
 * `.cmd` does not, as `cmd` reads its arguments again. Elsewhere the name is
 * left to the system.
 */
export function programPath(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!windows) return name;
  if (/^[A-Za-z]:[\\/]/.test(name)) return /\.exe$/i.test(name) ? name : undefined;
  if (/[\\/:]/.test(name)) return undefined;
  const file = /\.exe$/i.test(name) ? name : `${name}.exe`;
  return onPath(file, env).find((path) => isFile(path) && onlyOurs(path));
}

/**
 * A command as it may be started, its program by its full path. All that the node
 * starts by a name goes through here, whatever folder it is started in.
 */
export function runnable(
  cmd: readonly string[],
  env: Record<string, string | undefined> = process.env,
): string[] {
  const [name = "", ...args] = cmd;
  const program = programPath(name, env);
  if (!program)
    throw new Error(
      windows && /\.(?:cmd|bat|ps1)$/i.test(name)
        ? `${name} is a script, which the node does not run: name the program itself, an .exe.`
        : `${name} was not found on this computer.`,
    );
  return [program, ...args];
}

/** The full path of a program on `PATH`, on every system; undefined when there is none to run. */
export const programOf = (
  name: string,
  env: Record<string, string | undefined>,
): string | undefined =>
  windows ? programPath(name, env) : (Bun.which(name, { PATH: env.PATH ?? "" }) ?? undefined);
