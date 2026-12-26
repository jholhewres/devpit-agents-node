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

/**
 * Since 1.2, in both: a turn may take documents with its text (`turn.file`, and
 * `input.files` in `turn.start`). Only turns, as with pictures.
 */
export const INPUT_FILES = "input.files";

/** The most text a file gives, in UTF-8 bytes; past it, `truncated`. */
export const MAX_FILE_TEXT = 512 * 1024;
/** The most base64 one picture takes, as a file or as a turn's input. */
export const MAX_IMAGE_BASE64 = 700 * 1024;
/** The most pictures one turn takes. */
export const MAX_TURN_IMAGES = 4;

export const imageType = z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const fileTextType = z.enum(["text/markdown", "text/plain", "application/json"]);
/** What a document of a turn may be. Text is UTF-8; `.log` is `text/plain`. */
export const turnFileType = z.enum([
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);
/** The most documents one turn takes. */
export const MAX_TURN_FILES = 4;
/** The most bytes of a turn's documents together, decoded. */
export const MAX_TURN_FILES_BYTES = 8 * 1024 * 1024;
/** The most bytes of one that is text: a model reads all of it. */
export const MAX_TURN_TEXT_BYTES = 256 * 1024;
/** The most parts one comes in, each up to `MAX_IMAGE_BASE64`. */
export const MAX_FILE_PARTS = 16;
/** The CLIs that take a PDF. With another, a turn that has one ends with `file_unsupported`. */
export const PDF_CLIS: readonly string[] = ["claude", "opencode"];

const base64 = z
  .string()
  .max(MAX_IMAGE_BASE64)
  .regex(/^[A-Za-z0-9+/]*={0,2}$/);

/**
 * Cloud → node: a file `agentId` read or wrote. The node reads only a file that a
 * session of that agent on this computer opened with its CLI's own file tools, inside
 * its scope and the allow-list, never a secret's; anything else is `not_allowed`.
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

/**
 * Cloud → node, before the `turn.start` that names it: one part of a document of a
 * turn's input. The node keeps it in memory for a minute after the last part of any
 * document of that turn, and ten minutes at most from the turn's first part.
 */
export const turnFile = message("turn.file", {
  turnId: entityId,
  fileId: entityId,
  part: z
    .number()
    .int()
    .min(0)
    .max(MAX_FILE_PARTS - 1),
  data: base64.min(1),
});

/** In `turn.start.input.files`: a document whose parts were sent before it. */
export const turnFileRef = z
  .object({
    fileId: entityId,
    /** As the person's computer calls it, without its folder: data, for the model to read. */
    name: z.string().min(1).max(200),
    mediaType: turnFileType,
    bytes: z.number().int().min(1).max(MAX_TURN_FILES_BYTES),
    parts: z.number().int().min(1).max(MAX_FILE_PARTS),
  })
  .refine((f) => f.mediaType === "application/pdf" || f.bytes <= MAX_TURN_TEXT_BYTES, {
    message: "text is too large",
  });

export type FileQuery = z.infer<typeof fileQuery>;
export type FileState = z.infer<typeof fileState>;
export type TurnImage = z.infer<typeof turnImage>;
export type TurnFile = z.infer<typeof turnFile>;
export type TurnFileRef = z.infer<typeof turnFileRef>;
