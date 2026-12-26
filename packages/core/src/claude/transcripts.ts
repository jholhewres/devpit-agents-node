import { join } from "node:path";
import { tryCanonical } from "../canonical.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The file Claude Code keeps conversation `id` in, under `configDir`; undefined
 * when there is none, or when a link there leads out of it.
 */
export async function conversationFile(
  configDir: string,
  id: string,
  apart = false,
): Promise<string | undefined> {
  if (!ID.test(id)) return undefined;
  const projects = join(configDir, "projects");
  for await (const found of new Bun.Glob(`*/${id}.jsonl`).scan({
    cwd: projects,
    onlyFiles: true,
  })) {
    const file = tryCanonical(join(projects, found));
    // A person can write all of their folder: what a link of theirs names is not read for them.
    const inside = join(tryCanonical(configDir) ?? "", "projects", found);
    return apart && file !== inside ? undefined : file;
  }
  return undefined;
}
