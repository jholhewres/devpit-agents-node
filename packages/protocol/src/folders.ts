import { z } from "zod";
import { absolutePath, entityId, instant, message } from "./envelope.ts";

/**
 * Since 1.2, in `hello.capabilities`: the node finds the project folders its operator
 * already uses in the CLIs, so that the web may suggest them (`folders.query`, `folders.found`).
 */
export const FOLDERS_SUGGEST = "folders.suggest";

/** The most folders one `folders.found` names. */
export const MAX_SUGGESTED_FOLDERS = 100;

/** The CLI whose own sessions name a folder. */
export const folderSource = z.enum(["claude", "codex"]);

/** Cloud → node: which project folders its operator uses. */
export const foldersQuery = message("folders.query", { queryId: entityId });

/** A folder the operator worked in with a CLI, as the node resolved it. Its path is data. */
export const suggestedFolder = z.object({
  path: absolutePath,
  sources: z.array(folderSource).min(1).max(folderSource.options.length),
  /** When a session in it was last written to. */
  usedAt: instant,
  /** Whether the node's allow-list opens it. The cloud works this out for itself too. */
  allowed: z.boolean(),
});

/**
 * Node → cloud: the folders found. One the allow-list does not open is only counted,
 * unless the operator said on the node that its path may be told; the cloud cannot.
 */
export const foldersFound = message("folders.found", {
  queryId: entityId,
  folders: z.array(suggestedFolder).max(MAX_SUGGESTED_FOLDERS),
  /** How many the allow-list does not open, those named in `folders` included. */
  outside: z.number().int().min(0).max(1_000_000),
  /** A limit was reached: there may be more than was told or counted. */
  partial: z.boolean(),
});

export type FolderSource = z.infer<typeof folderSource>;
export type FoldersQuery = z.infer<typeof foldersQuery>;
export type SuggestedFolder = z.infer<typeof suggestedFolder>;
export type FoldersFound = z.infer<typeof foldersFound>;
