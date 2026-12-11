import type { AgentScope } from "@devpit/protocol";
import { type FolderCheck, tryCanonical, within } from "./allowlist.ts";

export const OUTSIDE_SCOPE = "outside_scope";

/**
 * Whether `path` lies inside an agent's scope. A free scope, or none (an older
 * cloud), allows any path; a folders scope only paths inside one of its
 * folders, both resolved, so a link inside a scope folder cannot lead out of it.
 * The allow-list is checked apart: a scope never widens it.
 */
export function inScope(scope: AgentScope | undefined, path: string): boolean {
  if (!scope || scope.kind === "free") return true;
  const real = tryCanonical(path);
  if (!real) return false;
  return scope.folders.some((folder) => {
    const root = tryCanonical(folder);
    return root !== undefined && within(real, root);
  });
}

/** Whether a project is one the scope names; a free scope, or none, allows any. */
export function projectInScope(scope: AgentScope | undefined, projectId: string): boolean {
  if (!scope || scope.kind === "free") return true;
  return scope.projects?.some((p) => p.id === projectId) ?? false;
}

/** The folders a process may see: the allow-list, cut down to its scope. */
export function scopedFolders(
  scope: AgentScope | undefined,
  allowList: { list(): string[]; check(path: string): FolderCheck },
): string[] {
  const allowed = allowList.list();
  if (!scope || scope.kind === "free") return allowed;
  const seen = new Set(allowed.filter((folder) => inScope(scope, folder)));
  for (const folder of scope.folders) {
    const check = allowList.check(folder);
    if (check.ok) seen.add(check.path);
  }
  return [...seen].sort();
}

/** The refusal text for a path or project outside the scope, with its code. */
export const outsideScope = (what: string) => ({
  reason: `Outside this agent's scope: ${what} (${OUTSIDE_SCOPE})`,
  code: OUTSIDE_SCOPE,
});
