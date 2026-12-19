import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { programPath, variable } from "./programs.ts";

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

/**
 * Claude Code on Windows, as its installer, winget or npm puts it there. A
 * program started before it was installed has an older PATH, so the places
 * they use are looked in too.
 */
export function windowsClaude(env: Env = process.env): string | undefined {
  const onPath = programPath("claude", env);
  if (onPath && isProgram(onPath)) return onPath;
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
    `${homedir()}\\.local\\bin\\claude.exe`,
    ...(local ? [`${local}\\Microsoft\\WinGet\\Links\\claude.exe`, ...wingetPackages(local)] : []),
    ...(roaming ? [inNpm(`${roaming}\\npm`)] : []),
    ...folders.map(inNpm),
  ].find(isProgram);
}
