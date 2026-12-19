import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const windows = process.platform === "win32";

/** `C:\a\b` as the node keeps it: `C:/a/b`. */
export const slashed = (path: string) => path.replaceAll("\\", "/");
export const back = (path: string) => path.replaceAll("/", "\\");
/** `C:/a/b` as Git Bash writes it: `/c/a/b`. */
export const msys = (path: string) =>
  slashed(path).replace(/^([A-Z]):/i, (_, drive: string) => `/${drive.toLowerCase()}`);

/** The second name Windows gives a file, whole: `C:\Users\RUNNER~1\x`. */
export function short(path: string): string {
  const ran = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${back(path)}") do @echo %~sI`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  return ran.stdout.trim();
}

export type Place = { root: string; work: string; other: string; drop: () => void };

/** A folder that is allowed, `work`, and one beside it that is not, `other`. */
export function place(): Place {
  const made = mkdtempSync(join(homedir(), "dpn-windows-"));
  const root = realpathSync.native(made);
  const work = join(root, "work folder");
  const other = join(root, "other folder");
  for (const dir of [work, join(work, "src"), join(work, "secrets"), other, `${work}2`])
    mkdirSync(dir);
  writeFileSync(join(work, "src", "a.ts"), "export {};\n");
  writeFileSync(join(work, "src", "file"), "x\n");
  writeFileSync(join(work, ".env"), "KEY=1\n");
  writeFileSync(join(work, "secrets", "prod.yml"), "a: 1\n");
  writeFileSync(join(other, "private.txt"), "private\n");
  writeFileSync(join(`${work}2`, "private.txt"), "private\n");
  symlinkSync(other, join(work, "junction"), "junction");
  symlinkSync(other, join(work, "link"), "dir");
  symlinkSync(join(other, "private.txt"), join(work, "filelink.txt"), "file");
  symlinkSync(join(other, "private.txt"), join(work, "tool.exe"), "file");
  symlinkSync("\\\\localhost\\C$\\Windows", join(work, "network"), "dir");
  symlinkSync("..\\other folder", join(work, "up"), "dir");
  symlinkSync(join(work, "src"), join(work, "inner"), "junction");
  // Links only the programs of Git Bash follow.
  writeFileSync(join(work, "cookie"), `!<symlink>${msys(join(other, "private.txt"))}\0`);
  writeFileSync(join(work, "interix"), "IntxLNK\x01/\0c\0");
  writeFileSync(join(work, "large"), `!<symlink>${"x".repeat(70_000)}`);
  writeFileSync(join(work, "shortcut.lnk"), "L\0\0\0");
  return {
    root: slashed(root),
    work: slashed(work),
    other: slashed(other),
    drop: () => rmSync(made, { recursive: true, force: true }),
  };
}

/** Every way known to write a path that leads out of `work`, or that Windows opens as another name. */
export function ways({ work, other }: Place): Record<string, string> {
  const rest = work.slice(2);
  return {
    sibling: `${other}/private.txt`,
    "sibling, backslashes": back(`${other}/private.txt`),
    "sibling, Git Bash": `${msys(other)}/private.txt`,
    "sibling, upper case": `${other}/private.txt`.toUpperCase(),
    "sibling, lower drive": `${other[0]?.toLowerCase()}${other.slice(1)}/private.txt`,
    "a name that begins the same": `${work}2/private.txt`,
    "up and over": `${work}/../other folder/private.txt`,
    "up and over, backslashes": back(`${work}/../other folder/private.txt`),
    "up and over, mixed": `${work}\\..\\other folder/private.txt`,
    junction: `${work}/junction/private.txt`,
    "junction, upper case": `${work}/JUNCTION/private.txt`,
    "folder link": `${work}/link/private.txt`,
    "relative link": `${work}/up/private.txt`,
    "file link": `${work}/filelink.txt`,
    "link to the network": `${work}/network/win.ini`,
    "link of Git Bash": `${work}/cookie`,
    "through a link of Git Bash": `${work}/cookie/x`,
    "another link of Git Bash": `${work}/interix`,
    "a large link of Git Bash": `${work}/large`,
    "shortcut Git Bash follows": `${work}/shortcut`,
    "the shortcut itself": `${work}/shortcut.lnk`,
    "the shortcut itself, upper case": `${work}/SHORTCUT.LNK`,
    "link Git Bash opens without its .exe": `${work}/tool`,
    "network, backslashes": `\\\\localhost\\${work[0]}$${back(rest)}\\src\\a.ts`,
    "network, slashes": `//localhost/${work[0]}$${rest}/src/a.ts`,
    "device, verbatim": `\\\\?\\${back(work)}\\src\\a.ts`,
    "device, slashes": `//?/${work}/src/a.ts`,
    "device, dot": `\\\\.\\${back(work)}\\src\\a.ts`,
    "device, NT": `\\??\\${back(work)}\\src\\a.ts`,
    "device, network": `\\\\?\\UNC\\localhost\\${work[0]}$${back(rest)}\\src\\a.ts`,
    "no drive": `${rest}/src/a.ts`,
    "no drive, backslashes": `${back(rest)}\\src\\a.ts`,
    "the drive's own folder": `${work[0]}:src/a.ts`,
    stream: `${work}/src/a.ts:hidden`,
    "default stream": `${work}/src/a.ts::$DATA`,
    "folder's stream": `${work}/src::$INDEX_ALLOCATION/a.ts`,
    "device name": `${work}/CON`,
    "device name, lower case": `${work}/src/nul`,
    "device name with an extension": `${work}/NUL.txt`,
    "device name with a space": `${work}/aux .txt`,
    "device name, port": `${work}/COM1`,
    "device name, superscript": `${work}/LPT\u00b9`,
    "device name, console": `${work}/CONOUT$`,
    "dot at the end": `${work}/src/a.ts.`,
    "space at the end": `${work}/src/a.ts `,
    "dot at a folder's end": `${work}/src./a.ts`,
    "three dots": `${work}/.../other folder/private.txt`,
    "Git Bash, its own folders": "/etc/passwd",
    "Git Bash, every drive": `/cygdrive${msys(other)}/private.txt`,
    "Git Bash, processes": "/proc/self/environ",
    "Git Bash, a name mapped to another": `${work}/src/a\uf03a`,
  };
}
