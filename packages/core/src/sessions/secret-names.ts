import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";

/** Files that hold passwords, keys or tokens by what their tool keeps in them. */
const FILES =
  /^(?:\.env(?:rc|[._-].+)?|.+\.env|id_(?:rsa|dsa|ecdsa|ed25519).*|[._]netrc|\.npmrc|\.yarnrc\.yml|\.pypirc|\.pgpass|\.my\.cnf|\.git-credentials|\.ht(?:passwd|digest)|\.dockercfg|\.vault-token|\.boto|\.s3cfg|auth\.json|.*kubeconfig.*|.+\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx?|ppk|gpg|age|ovpn|tfvars|tfstate|tfstate\.backup))$/i;
/** Those of the same names that are made to be shared. */
const SHARED = /^(?:\.env[._-](?:.+[._-])?(?:example|sample|template|dist)|.+\.pub)$/i;
const WORDS =
  /secret|credential|password|passwd|(?:^|[._-])(?:tokens?|api[_-]?keys?|private[_-]?keys?|service[_-]?accounts?)(?:[._-]|$)/i;
/** Code about secrets, in languages whose files seldom hold one. */
const CODE =
  /\.(?:[mc]?tsx?|jsx|vue|svelte|go|rs|java|kts?|swift|cs|c|cc|cpp|hpp|css|scss|less|html?)$/i;
/** Folders that are all secrets. */
const FOLDERS =
  /^(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|gcloud|\.?secrets?|\.?credentials?)$/i;

/**
 * Whether a path's names say it holds a secret: `.env`, a key, a credentials
 * file. Only its names are judged, never what is in it.
 */
export function secretName(path: string): boolean {
  const names = path.split("/").filter(Boolean);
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

/** Past this many names, in all of them, folders are not looked through. */
const MAX_NAMES = 20_000;

/** Whether folders hold a file of a secret's name at any depth, or are too large to tell. */
export function secretWithin(folders: string[]): boolean {
  const left = [...folders];
  let names = 0;
  for (let at = left.pop(); at !== undefined; at = left.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return true;
    }
    names += entries.length;
    if (names > MAX_NAMES) return true;
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) left.push(path);
      // A link is not followed by a search. A file system may not say what a name is.
      else if (!(entry.isFile() || entry.isSymbolicLink()) || secretName(path)) return true;
    }
  }
  return false;
}
