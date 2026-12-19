import { lstatSync } from "node:fs";
import { attributesOf } from "./acl.ts";

const HIDDEN = 0x2;
const SYSTEM = 0x4;

const missing = (path: string) => {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

/**
 * Whether Windows hides a folder or one it is in, below `home`, or marks it as
 * the system's: no name says so there. Both paths are resolved. One that is not
 * made yet is not hidden; one that cannot be looked at counts as hidden.
 * `git` lets through a repository's `.git`, which git hides itself.
 */
export function hiddenOn(real: string, home: string, git = false): boolean {
  const base = home.endsWith("/") ? home : `${home}/`;
  if (!real.startsWith(base)) return true;
  const names = real.slice(base.length).split("/");
  for (const [i, name] of names.entries()) {
    // Not the home's own repository, as in any other system.
    if (git && i > 0 && name.toLowerCase() === ".git") return false;
    const path = base + names.slice(0, i + 1).join("/");
    const attributes = attributesOf(path);
    if (attributes === undefined) return !missing(path);
    if (attributes & (HIDDEN | SYSTEM)) return true;
  }
  return false;
}
