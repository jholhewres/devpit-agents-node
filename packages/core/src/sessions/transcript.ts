import { constants } from "node:fs";
import { type FileHandle, open, readlink } from "node:fs/promises";

/** Read this much at a time: what is in one holds the node for a few milliseconds at most. */
const PIECE_BYTES = 64 * 1024;
/** Nothing further from the end than this is looked at. */
const MAX_BYTES = 32 * 1024 * 1024;
/** A longer line is passed over: a reply is far shorter, and parsing one holds the node. */
const LINE_BYTES = 512 * 1024;
const LF = 10;

/**
 * Opens a conversation's file, whose path was resolved and judged before. The
 * session's programs can write there: no link is followed, also one put in the
 * place of a folder above it since, and a FIFO does not hang the open.
 */
export async function openConversation(path: string): Promise<FileHandle> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const file = await open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (process.platform === "linux" && (await readlink(`/proc/self/fd/${file.fd}`)) !== path)
      throw new Error("the file is no longer where it was");
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/**
 * The lines of a file that hold something, from its last to its first, read in
 * pieces from its end: what is wanted of a conversation is near there, and it
 * may be many MB long. Programs of the session can write the file, or put
 * another thing in its place.
 */
export async function* linesFromEnd(
  path: string,
  { pieceBytes = PIECE_BYTES, lineBytes = LINE_BYTES } = {},
): AsyncGenerator<string> {
  const file = await openConversation(path);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    /** The pieces of a line whose start is still to be read, the last first. */
    let tail: Uint8Array[] = [];
    let held = 0;
    const line = (start: Uint8Array) => {
      const fits = held + start.length <= lineBytes;
      const whole = fits ? Buffer.concat([start, ...tail.reverse()]).toString("utf8") : "";
      tail = [];
      held = 0;
      return whole;
    };
    for (let end = info.size; end > Math.max(0, info.size - MAX_BYTES); ) {
      const start = Math.max(0, end - pieceBytes);
      const piece = new Uint8Array(end - start);
      const { bytesRead } = await file.read(piece, 0, piece.length, start);
      // Cut shorter meanwhile: what it was is gone.
      if (bytesRead < piece.length) return;
      end = start;
      let upTo = piece.length;
      for (let at = piece.lastIndexOf(LF); at !== -1; ) {
        const whole = upTo - at > 1 || held ? line(piece.subarray(at + 1, upTo)) : "";
        if (whole) yield whole;
        upTo = at;
        at = at === 0 ? -1 : piece.lastIndexOf(LF, at - 1);
      }
      held += upTo;
      if (held <= lineBytes) tail.push(piece.subarray(0, upTo));
      else tail = [];
      if (start === 0) {
        const first = line(new Uint8Array());
        if (first) yield first;
      }
    }
  } finally {
    await file.close();
  }
}

/** What a line of a Claude Code transcript says as the assistant, if anything. */
function replyIn(line: string): string {
  // Most of a transcript is what tools returned: not parsed to find that out.
  if (!line.includes('"assistant"')) return "";
  let entry: { type?: unknown; message?: { content?: unknown } } | null;
  try {
    entry = JSON.parse(line);
  } catch {
    return "";
  }
  const content = entry?.type === "assistant" ? entry.message?.content : undefined;
  if (!Array.isArray(content)) return "";
  return (content as ({ type?: unknown; text?: unknown } | null)[])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part?.text)
    .join("\n");
}

/** The last replies a Claude Code transcript holds, oldest first, each cut to `maxChars`. */
export async function lastReplies(path: string, limit: number, maxChars = 8000): Promise<string[]> {
  const out: string[] = [];
  for await (const line of linesFromEnd(path)) {
    if (out.length >= limit) break;
    const reply = replyIn(line);
    if (reply) out.push(reply.slice(0, maxChars));
  }
  return out.reverse();
}

/** A prompt with an image of its person's holds it whole. */
const PROMPT_BYTES = 16 * 1024 * 1024;
/** From this many characters on, a text found within a prompt is there for no other reason. */
const TELLING = 12;
const squeezed = (text: string) => text.replace(/\s+/g, "");

/**
 * Whether a Claude Code transcript has `text` as a prompt of its person, sent
 * at `since` or later. One it keeps in other words is not found. With `shown`,
 * what the input held once the text was in it, one that has more around the text
 * counts too; a short text then needs what was shown there as well, as "ok" is
 * in many a prompt.
 */
export async function wasPrompted(
  path: string,
  text: string,
  since: number,
  shown?: string,
): Promise<boolean> {
  const sought = text.trim();
  const within = (prompt: string) =>
    prompt.includes(sought) &&
    (sought.length >= TELLING || (!!shown && squeezed(prompt).includes(squeezed(shown))));
  /** Later than what is read now, its person took the queue back into the input. */
  let takenBack = false;
  for await (const line of linesFromEnd(path, { lineBytes: PROMPT_BYTES })) {
    if (!/"type":\s*"(?:user|queue-operation)"/.test(line)) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    // Sent while the CLI worked, it may be nowhere but in its queue.
    const queued = entry?.type === "queue-operation";
    if (!entry || !(queued || entry.type === "user") || entry.isSidechain || entry.isMeta) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (!(at >= since)) return false;
    if (queued) {
      if (entry.operation === "popAll") takenBack = true;
      // The CLI took it in as it worked: nothing taken back later undoes that.
      const read = entry.operation === "remove" && entry.reason === "absorbed_mid_turn";
      const waits = entry.operation === "enqueue" && !takenBack;
      if (!(read || waits) || shown === undefined) continue;
      if (typeof entry.content === "string" && within(entry.content)) return true;
      continue;
    }
    const content = (entry.message as { content?: unknown } | undefined)?.content;
    const parts: unknown[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
    const texts = (parts as ({ type?: unknown; text?: unknown } | null)[]).flatMap((part) =>
      part?.type === "text" && typeof part.text === "string" ? [part.text] : [],
    );
    if (parts.length === 1 && texts[0]?.trim() === sought) return true;
    // With an image of theirs it has more parts.
    if (shown !== undefined && within(texts.join("\n"))) return true;
  }
  return false;
}

const INTERRUPTED = /^\[Request interrupted by user(?: for tool use)?\]\s*$/;

type Entry = Record<string, unknown>;

/** The conversation's own entries, last first: not a subagent's, nor the CLI's own notes. */
async function* entriesFromEnd(path: string): AsyncGenerator<Entry> {
  for await (const line of linesFromEnd(path)) {
    if (!/"type":\s*"(?:user|assistant)"/.test(line)) continue;
    let entry: Entry | null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || entry.isSidechain || entry.isMeta) continue;
    if (entry.type === "user" || entry.type === "assistant") yield entry;
  }
}

const timeOf = (entry: Entry) =>
  typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;

/** Whether an entry is the CLI's word that the person stopped it. */
function isInterruption(entry: Entry): boolean {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  const parts: unknown[] = Array.isArray(content) ? content : [{ type: "text", text: content }];
  const [only] = parts as ({ type?: unknown; text?: unknown } | null)[];
  if (entry.type !== "user" || parts.length !== 1 || only?.type !== "text") return false;
  return typeof only.text === "string" && INTERRUPTED.test(only.text);
}

/**
 * When the person stopped the last turn of a Claude Code transcript, if nothing
 * came after it: Esc, or a "No" to a permission prompt. The CLI fires no hook then.
 */
export async function interruptedAt(path: string): Promise<number | undefined> {
  for await (const entry of entriesFromEnd(path)) {
    const at = isInterruption(entry) ? timeOf(entry) : Number.NaN;
    return Number.isFinite(at) ? at : undefined;
  }
  return undefined;
}

/** Whether a turn was stopped at `since` or later, whatever the CLI went on to after it. */
export async function interruptedSince(path: string, since: number): Promise<boolean> {
  for await (const entry of entriesFromEnd(path)) {
    if (timeOf(entry) < since) return false;
    if (isInterruption(entry)) return true;
  }
  return false;
}
