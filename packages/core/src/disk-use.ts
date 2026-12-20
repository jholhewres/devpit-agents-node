import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { conversationsOf, keptAgents } from "./cleanup.ts";

/** Bytes on disk, by what they are. */
export type DiskUse = {
  /** The node's own folder: its state, its agents' folders and the open sessions' temporary files. */
  home: number;
  /** What Claude Code keeps of the conversations the node had as its agents. */
  conversations: number;
  /** The installed versions of the node; absent when it was not installed. */
  versions?: number;
};

/** What a file or a folder takes, links not followed; what cannot be read counts nothing. */
export async function sizeOf(path: string): Promise<number> {
  const is = await lstat(path).catch(() => undefined);
  if (!is) return 0;
  // Windows says no blocks.
  let bytes = is.blocks ? is.blocks * 512 : is.size;
  if (!is.isDirectory()) return bytes;
  for (const name of await readdir(path).catch(() => [] as string[]))
    bytes += await sizeOf(join(path, name));
  return bytes;
}

export async function diskUse(at: {
  home: string;
  agentsDir: string;
  conversationsDir: string;
  versions?: string;
}): Promise<DiskUse> {
  let conversations = 0;
  for (const id of await keptAgents(at))
    for (const { paths } of await conversationsOf(id, at).catch(() => []))
      for (const path of paths) conversations += await sizeOf(path);
  return {
    home: await sizeOf(at.home),
    conversations,
    ...(at.versions ? { versions: await sizeOf(at.versions) } : {}),
  };
}
