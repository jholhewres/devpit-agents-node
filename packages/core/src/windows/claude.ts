import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { onlyOurs, variable } from "./programs.ts";

type Env = Record<string, string | undefined>;

/** npm leaves a short text in its place when it could not bring the program itself. */
const isProgram = (path: string) => {
  try {
    const found = statSync(path);
    return found.isFile() && found.size > 1024 * 1024;
  } catch {
    return false;
  }
};

/** npm's `claude` is a script, which runs this program of its package. */
const inNpm = (dir: string) => `${dir}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;

/** What winget keeps its portable programs in: the package's name, then its source's. */
function wingetPackages(local: string): string[] {
  const dir = `${local}\\Microsoft\\WinGet\\Packages`;
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith("Anthropic.ClaudeCode_"))
      .map((name) => `${dir}\\${name}\\claude.exe`);
  } catch {
    return [];
  }
}

/** Where its installer, winget and npm put it, after the folders of `PATH`. */
function places(env: Env): string[] {
  const roaming = variable(env, "APPDATA");
  const local = variable(env, "LOCALAPPDATA");
  const folders = (variable(env, "PATH") ?? "")
    .split(";")
    .map((dir) =>
      dir
        .trim()
        .replace(/^"(.*)"$/, "$1")
        .replace(/[\\/]+$/, ""),
    )
    .filter((dir) => /^[A-Za-z]:[\\/]/.test(dir));
  return [
    ...folders.map((dir) => `${dir}\\claude.exe`),
    `${homedir()}\\.local\\bin\\claude.exe`,
    ...(local ? [`${local}\\Microsoft\\WinGet\\Links\\claude.exe`, ...wingetPackages(local)] : []),
    ...(roaming ? [inNpm(`${roaming}\\npm`)] : []),
    ...folders.map(inNpm),
  ].filter(isProgram);
}

/**
 * Claude Code on Windows. A program started before it was installed has an
 * older PATH, so the places its installers use are looked in too. One that
 * another account could change is never it.
 */
export const windowsClaude = (env: Env = process.env): string | undefined =>
  places(env).find(onlyOurs);

/** One that is there and not run, as another account could change it; undefined when one may run. */
export function refusedClaude(env: Env = process.env): string | undefined {
  const found = places(env);
  return found.some(onlyOurs) ? undefined : found[0];
}
