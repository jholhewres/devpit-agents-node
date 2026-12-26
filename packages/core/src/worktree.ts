import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tryCanonical } from "./canonical.ts";

/** Far over any path git writes in these files. */
const MAX_BYTES = 8_192;

/** One of git's small files, itself and not a link or a pipe; undefined for anything else. */
function gitText(path: string): string | undefined {
  try {
    const is = lstatSync(path);
    if (!is.isFile() || is.size > MAX_BYTES) return undefined;
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

/**
 * Whether `folder` is the root of a git worktree of the repository whose main checkout is `main`,
 * by git's own files alone: the worktree names the repository, and the repository names it back.
 * A `.git` file by itself may say anything.
 */
export function isWorktreeOf(folder: string, main: string): boolean {
  const [root, repository] = [tryCanonical(folder), tryCanonical(main)];
  if (!root || !repository || root === repository) return false;
  const link = join(root, ".git");
  const led = /^gitdir: ([^\r\n]+)$/.exec(gitText(link) ?? "")?.[1];
  const own = led && tryCanonical(resolve(root, led));
  const shared = tryCanonical(join(repository, ".git"));
  if (!own || !shared || basename(shared) !== ".git" || dirname(shared) !== repository)
    return false;
  if (dirname(own) !== join(shared, "worktrees")) return false;
  const back = gitText(join(own, "gitdir"));
  return back !== undefined && tryCanonical(resolve(own, back)) === link;
}
