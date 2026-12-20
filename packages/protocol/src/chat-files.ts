import { z } from "zod";
import { absolutePath, entityId, message } from "./envelope.ts";

/**
 * Since 1.2, in `hello.capabilities` and `welcome.capabilities`: the cloud may ask
 * for a file an agent named, to show it in the chat (`file.query`, `file.state`).
 */
export const FILES_READ = "files.read";
/**
 * Since 1.2, in both: a turn may take pictures with its text (`turn.image`, and
 * `input.images` in `turn.start`). Only turns: a session is never given one.
 */
export const INPUT_IMAGES = "input.images";

/** The most text a file gives, in UTF-8 bytes; past it, `truncated`. */
export const MAX_FILE_TEXT = 512 * 1024;
/** The most base64 one picture takes, as a file or as a turn's input. */
export const MAX_IMAGE_BASE64 = 700 * 1024;
/** The most pictures one turn takes. */
export const MAX_TURN_IMAGES = 4;

export const imageType = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const fileTextType = z.enum(["text/markdown", "text/plain", "application/json"]);
const base64 = z
  .string()
  .max(MAX_IMAGE_BASE64)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

/**
 * Cloud → node: a file `agentId` named. The node reads only a file that agent
 * named or wrote on this computer, inside its scope and the allow-list, never a
 * secret's; anything else is `not_allowed`.
 */
export const fileQuery = message("file.query", {
  queryId: entityId,
  agentId: entityId,
  path: absolutePath,
});

/** Node → cloud: the file, as text or a picture, or why not. */
export const fileState = message("file.state", {
  queryId: entityId,
  /** The path as asked. */
  path: absolutePath,
  refused: z
    .enum(["not_allowed", "not_found", "sensitive", "too_large", "not_supported", "rate_limited"])
    .optional(),
  mediaType: z.union([fileTextType, imageType]).optional(),
  /** Its size on disk. */
  bytes: z.number().int().min(0).optional(),
  text: z.string().max(MAX_FILE_TEXT).optional(),
  data: base64.optional(),
  /** The text is its first `MAX_FILE_TEXT` bytes. */
  truncated: z.boolean().optional(),
});

/**
 * Cloud → node, before the `turn.start` that names it: one picture of a turn's
 * input. The node keeps it in memory for a minute at most.
 */
export const turnImage = message("turn.image", {
  turnId: entityId,
  imageId: entityId,
  mediaType: imageType,
  data: base64.min(1),
});

/** In `turn.start.input.images`: a picture sent before it in a `turn.image`. */
export const turnImageRef = z.object({
  imageId: entityId,
  mediaType: imageType,
  bytes: z.number().int().min(1),
});

export type FileQuery = z.infer<typeof fileQuery>;
export type FileState = z.infer<typeof fileState>;
export type TurnImage = z.infer<typeof turnImage>;
