import { open } from "node:fs/promises";

/** Read this much at a time: parsing it holds the node for well under a millisecond. */
const PIECE_BYTES = 64 * 1024;
/** Nothing further from the end than this is looked at. */
const MAX_BYTES = 32 * 1024 * 1024;
const LF = 10;

/**
 * The lines of a file from its last to its first, read in pieces from its end:
 * what is wanted of a conversation is near there, and it may be many MB long.
 */
export async function* linesFromEnd(
  path: string,
  pieceBytes = PIECE_BYTES,
): AsyncGenerator<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    /** The pieces of a line whose start is still to be read, the last first. */
    let tail: Uint8Array[] = [];
    const line = (start: Uint8Array) => {
      const whole = Buffer.concat([start, ...tail.reverse()]).toString("utf8");
      tail = [];
      return whole;
    };
    for (let end = size; end > Math.max(0, size - MAX_BYTES); ) {
      const start = Math.max(0, end - pieceBytes);
      const piece = new Uint8Array(end - start);
      const { bytesRead } = await file.read(piece, 0, piece.length, start);
      // Cut shorter meanwhile: what it was is gone.
      if (bytesRead < piece.length) return;
      end = start;
      let upTo = piece.length;
      for (let at = piece.lastIndexOf(LF); at !== -1; ) {
        yield line(piece.subarray(at + 1, upTo));
        upTo = at;
        at = at === 0 ? -1 : piece.lastIndexOf(LF, at - 1);
      }
      tail.push(piece.subarray(0, upTo));
      if (start === 0) yield line(new Uint8Array());
    }
  } finally {
    await file.close();
  }
}

type Entry = { type?: string; message?: { content?: unknown } };

/** The last replies a Claude Code transcript holds, oldest first, each cut to `maxChars`. */
export async function lastReplies(path: string, limit: number, maxChars = 8000): Promise<string[]> {
  const out: string[] = [];
  for await (const line of linesFromEnd(path)) {
    if (out.length >= limit) break;
    // Most of a transcript is what tools returned: not parsed to find that out.
    if (!line.includes('"assistant"')) continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line) as Entry;
    } catch {
      continue;
    }
    if (entry.type !== "assistant" || !Array.isArray(entry.message?.content)) continue;
    const texts = (entry.message.content as { type?: string; text?: string }[])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string);
    if (texts.length) out.push(texts.join("\n").slice(0, maxChars));
  }
  return out.reverse();
}
