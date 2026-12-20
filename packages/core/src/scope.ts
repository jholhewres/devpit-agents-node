import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { AgentScope } from "@devpit/protocol";
import { type AllowList, type FolderCheck, tryCanonical, within } from "./allowlist.ts";

export const OUTSIDE_SCOPE = "outside_scope";

/**
 * Whether `path` lies inside an agent's scope. A free scope, or none (an older
 * cloud), allows any path; a folders scope only paths inside one of its
 * folders, both resolved, so a link inside a scope folder cannot lead out of it.
 * A scope folder that is itself a link holds nothing.
 * The allow-list is checked apart: a scope never widens it.
 */
export function inScope(scope: AgentScope | undefined, path: string): boolean {
  if (!scope || scope.kind === "free") return true;
  const real = tryCanonical(path);
  if (!real) return false;
  return scope.folders.some((folder) => {
    if (isLink(folder)) return false;
    const root = tryCanonical(folder);
    return root !== undefined && within(real, root);
  });
}

/**
 * A scope folder that is a link, or is reached through one, could come to lead anywhere: checked on the computer the agent works
 * on, whichever computer the cloud checked it on. One not there yet is not.
 */
function isLink(folder: string): boolean {
  let path = resolve(folder);
  for (;;) {
    const is = lstatSync(path, { throwIfNoEntry: false });
    if (is?.isSymbolicLink()) return true;
    const parent = dirname(path);
    if (parent === path) return false;
    path = parent;
  }
}

/** Why a folders scope may not be used at all: one of its folders is a link. */
export function scopeWithLink(scope: AgentScope | undefined): string | undefined {
  if (!scope || scope.kind === "free") return undefined;
  const link = scope.folders.find(isLink);
  return link
    ? `${link} in the agent's scope is a link or goes through one: name the folder itself, ${tryCanonical(link)}.`
    : undefined;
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
    if (isLink(folder)) continue;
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
      ? {
          scope: scope.folders.flatMap((folder) =>
            isLink(folder) ? [] : (tryCanonical(folder) ?? []),
          ),
        }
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
export const outsideScope = (what: string, why?: string) => ({
  reason: `Outside this agent's scope: ${what}${why ? `. ${why}` : ""} (${OUTSIDE_SCOPE})`,
  code: OUTSIDE_SCOPE,
});
