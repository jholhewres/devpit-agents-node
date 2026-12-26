import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { namesIn } from "../canonical.ts";

/** Files that hold passwords, keys or tokens by what their tool keeps in them. */
const FILES =
  /^(?:\.env(?:rc|[._-].+)?|.+\.env|id_(?:rsa|dsa|ecdsa|ed25519).*|[._]netrc|\.npmrc|\.yarnrc\.yml|\.pypirc|\.pgpass|\.my\.cnf|\.git-credentials|\.ht(?:passwd|digest)|\.dockercfg|\.vault-token|\.boto|\.s3cfg|auth\.json|.*kubeconfig.*|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx?|ppk|gpg|age|ovpn|tfvars|tfstate|tfstate\.backup))$/i;
/** Those of the same names that are made to be shared. */
const SHARED = /^(?:\.env[._-](?:.+[._-])?(?:example|sample|template|dist)|.+\.pub)$/i;
const WORDS =
  /secret|credential|password|passwd|(?:^|[._-])(?:tokens?|api[_-]?keys?|private[_-]?keys?|service[_-]?accounts?)(?:[._-]|$)|(?<!de|re)senhas?(?![a-z])|segredo|credencia(?:l|is)|chaves?[ ._-]?(?:de[ ._-]?)?(?:api|acesso|secretas?|privadas?)(?![a-z])/i;
/** Code about secrets, in languages whose files seldom hold one. */
const CODE =
  /\.(?:[mc]?tsx?|jsx|vue|svelte|go|rs|java|kts?|swift|cs|c|cc|cpp|hpp|css|scss|less|html?)$/i;
/** Folders that are all secrets. */
const FOLDERS =
  /^(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|gcloud|\.?secrets?|\.?credentials?|senhas?|segredos?|credenciais)$/i;

/**
 * Whether a path's names say it holds a secret: `.env`, a key, a credentials
 * file. Only its names are judged, never what is in it. A Mac's disk opens
 * `secrets` by `ſecrets` too, so a name is judged as such letters fold as well.
 */
export const secretName = (path: string): boolean =>
  named(path) || (/[^\0-\x7f]/.test(path) && named(path.normalize("NFKC").toUpperCase()));

function named(path: string): boolean {
  const names = namesIn(path).filter(Boolean);
  const file = names.pop() ?? "";
  if (CODE.test(file)) return false;
  return (
    ((FILES.test(file) || WORDS.test(file)) && !SHARED.test(file)) ||
    FOLDERS.test(file) ||
    names.some((name) => FOLDERS.test(name))
  );
}

/** Whether a search's file pattern asks for such a file: `.env*`, `*.{pem,key}`. */
export const secretGlob = (glob: string) =>
  glob.split(/[{},\s]+/).some((part) => part !== "" && secretName(part.replace(/[*?]+$/, "")));

/** What is left to look through folders with: for one command, or for all of a line. */
export type Scan = { names: number; end: number };
/** Past this many names, or this long, folders are not looked through. */
export const newScan = (): Scan => ({ names: 20_000, end: Date.now() + 2000 });

/** Whether folders hold a file of a secret's name at any depth, or are too large to tell. */
export function secretWithin(folders: string[], scan = newScan()): boolean {
  const left = [...folders];
  for (let at = left.pop(); at !== undefined; at = left.pop()) {
    if (Date.now() > scan.end) return true;
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return true;
    }
    scan.names -= entries.length;
    if (scan.names < 0) return true;
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) left.push(path);
      // A link is not followed by a search. A file system may not say what a name is.
      else if (!(entry.isFile() || entry.isSymbolicLink()) || secretName(path)) return true;
    }
  }
  return false;
}

/** Whether a file is git's settings, by its name, and holds a password or a token in an address or a header. */
export function holdsLogin(path: string): boolean {
  if (!/^config(?:\.worktree)?$/i.test(basename(path))) return false;
  try {
    return /https?:\/\/[^/\s"]*@|extraheader|password|token/i.test(readFileSync(path, "utf8"));
  } catch {
    return true;
  }
}
