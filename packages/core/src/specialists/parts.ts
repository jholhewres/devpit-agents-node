import { SPECIALIST_PARTS, type SpecialistPart, specialistPart } from "@devpit/protocol";
import type { Exec } from "../exec.ts";
import { maskTold } from "../mask.ts";
import { GIT_ENV, SAFE_GIT } from "./project.ts";

const LIST_MS = 20_000;
const MOST_LIST = 16 * 1024 * 1024;
/** A small repository may name the same folder over and over: past these it is not read. */
const MOST_FOLDERS = 20_000;
const DEEPEST = 64;
/** The most files one attack of devflow's reads: a larger folder is named by its folders. */
const MOST_FILES = 200;
/** Folders that only group a repository's packages: each package is a part. */
const GROUPS = new Set(["apps", "crates", "libs", "modules", "packages", "services"]);
/** Dependencies and what a build writes, when a repository keeps them. */
const NOT_CODE = new Set(
  "node_modules bower_components vendor venv dist build out target coverage __pycache__".split(" "),
);

type Folder = { files: number; folders: Map<string, Folder> };
const folder = (): Folder => ({ files: 0, folders: new Map() });

/**
 * The folders of the last commit an attack may be asked on, and how many files
 * are in none of them. Only paths and numbers are read; undefined when the
 * commit could not be. Files are counted as devflow counts them: plain ones,
 * none hidden, none whose name holds a control character.
 */
export async function partsOf(
  project: string,
  env: Record<string, string | undefined>,
  run: Exec,
): Promise<{ parts: SpecialistPart[]; partsLeft: number } | undefined> {
  const listed = await run(
    [...SAFE_GIT, "-c", `core.maxTreeDepth=${DEEPEST}`, "ls-tree", "-r", "-z", "HEAD"],
    {
      cwd: project,
      // Git holds a whole folder, and each it is in, before it prints any of it.
      // Nothing is fetched, also by a git that does not know GIT_NO_LAZY_FETCH.
      env: { ...env, ...GIT_ENV, GIT_ALLOW_PROTOCOL: "none", GIT_ALLOC_LIMIT: "8m" },
      timeoutMs: LIST_MS,
      maxBytes: MOST_LIST,
    },
  );
  if (listed.code !== 0 || listed.timedOut || listed.truncated) return undefined;

  const top = folder();
  let code = 0;
  let folders = 0;
  for (const entry of listed.stdout.split("\0")) {
    const tab = entry.indexOf("\t");
    const names = entry.slice(tab + 1).split("/");
    if (names.length > DEEPEST) return undefined;
    // A link or a submodule is no file to read.
    if (!entry.startsWith("100") || names.some((name) => name.startsWith("."))) continue;
    if (!names.slice(0, -1).some((name) => NOT_CODE.has(name))) code++;
    if (/\p{Cc}/u.test(entry.slice(tab + 1))) continue;
    let at = top;
    at.files++;
    for (const name of names.slice(0, -1)) {
      let next = at.folders.get(name);
      if (!next) {
        if (++folders > MOST_FOLDERS) return undefined;
        next = folder();
        at.folders.set(name, next);
      }
      next.files++;
      at = next;
    }
  }

  const found: { path: string; at: Folder }[] = [];
  const waiting: { path: string; at: Folder }[] = [{ path: "", at: top }];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    const { path, at } = next;
    const inside = [...at.folders].filter(([name]) => !NOT_CODE.has(name));
    const split = !path || GROUPS.has(path) || at.files > MOST_FILES;
    if (split && inside.length)
      for (const [name, one] of inside)
        waiting.push({ path: path ? `${path}/${name}` : name, at: one });
    else found.push(next);
  }
  found.sort((a, b) => b.at.files - a.at.files || (a.path < b.path ? -1 : 1));
  const parts: SpecialistPart[] = [];
  let partsLeft = code;
  for (const { path, at } of found) {
    if (parts.length === SPECIALIST_PARTS.most) break;
    const part = { path, files: at.files };
    if (path.includes("\uFFFD") || !specialistPart.safeParse(part).success) continue;
    // A name that reads as a secret is not told: it counts among what is left out.
    if (maskTold(path) !== path) continue;
    parts.push(part);
    partsLeft -= codeIn(at);
  }
  return { parts, partsLeft };
}

/** A folder's files but those in dependencies and generated folders. */
function codeIn(at: Folder): number {
  let sum = at.files;
  const waiting = [...at.folders];
  for (let next = waiting.pop(); next; next = waiting.pop()) {
    const [name, one] = next;
    if (NOT_CODE.has(name)) sum -= one.files;
    else waiting.push(...one.folders);
  }
  return sum;
}
