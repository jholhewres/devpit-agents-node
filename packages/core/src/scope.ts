import type { AgentScope } from "@devpit/protocol";
import { type AllowList, type FolderCheck, tryCanonical, within } from "./allowlist.ts";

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

/** The folders a process may open sessions in: the allow-list, cut down to its scope. */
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

/**
 * The folders a session reads unasked besides its own: the ones a person listed,
 * inside its scope. Automatic, nobody chose them one by one, so there are none.
 */
export function unaskedFolders(
  scope: AgentScope | undefined,
  allowList: Pick<AllowList, "automatic" | "list" | "check">,
): string[] {
  return allowList.automatic ? [] : scopedFolders(scope, allowList);
}

/** What a person may be asked to open to a session that only reads: for its guard, which asks. */
export function openableBy(
  scope: AgentScope | undefined,
  allowList: Pick<AllowList, "automatic" | "listed" | "personHome">,
) {
  return {
    home: allowList.personHome,
    listed: allowList.listed(),
    automatic: allowList.automatic,
    ...(scope?.kind === "folders"
      ? { scope: scope.folders.flatMap((folder) => tryCanonical(folder) ?? []) }
      : {}),
  };
}

/** Whether a project, by its id or its folder on this node, lies inside the scope. */
export function projectRefInScope(
  scope: AgentScope | undefined,
  project: { id: string; folder?: string | undefined },
): boolean {
  return (
    projectInScope(scope, project.id) ||
    (project.folder !== undefined && inScope(scope, project.folder))
  );
}

/**
 * Whether a scope another agent is given stays inside the caller's own: a
 * scoped caller never hands out `free`, nor a folder or project outside its scope.
 */
export function scopeWithin(
  caller: AgentScope | undefined,
  given: { kind: string; folders?: string[]; projectIds?: string[] } | undefined,
  projectIds: string[] = [],
): boolean {
  if (!caller || caller.kind === "free") return true;
  if (given?.kind === "free") return false;
  const folders = given?.folders ?? [];
  const projects = [...(given?.projectIds ?? []), ...projectIds];
  return (
    folders.every((folder) => inScope(caller, folder)) &&
    projects.every((id) => projectInScope(caller, id))
  );
}

/** The refusal text for a path or project outside the scope, with its code. */
export const outsideScope = (what: string) => ({
  reason: `Outside this agent's scope: ${what} (${OUTSIDE_SCOPE})`,
  code: OUTSIDE_SCOPE,
});
