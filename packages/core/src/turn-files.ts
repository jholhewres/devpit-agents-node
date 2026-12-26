import {
  MAX_TURN_FILES_BYTES,
  MAX_TURN_TEXT_BYTES,
  type TurnFile,
  type TurnFileRef,
} from "@devpit/protocol";
import { flatten, markData } from "./mcp/data.ts";

/** How long a document waits for its next part, or for the turn that names it. */
const KEEP_MS = 60_000;
/** The most bytes waiting at once, of all turns. */
const MAX_WAITING = 4 * MAX_TURN_FILES_BYTES;

/** A PDF as Claude Code takes it in its input. */
export type PdfBlock = {
  type: "document";
  title: string;
  source: { type: "base64"; media_type: "application/pdf"; data: string };
};

type Waiting = { parts: Map<number, Buffer>; bytes: number; timer: ReturnType<typeof setTimeout> };

/** The text of a document that is text; undefined when it is not. */
function textOf(bytes: Buffer): string | undefined {
  if (bytes.length > MAX_TURN_TEXT_BYTES || bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * The documents of turns that have not started yet, in memory only and for a minute
 * at most. What each is comes from its bytes, and its text and name are data.
 */
export class TurnFiles {
  private readonly waiting = new Map<string, Waiting>();
  private held = 0;

  /** Keeps a part of a document for its turn. */
  keep({ turnId, fileId, part, data }: TurnFile): void {
    const key = `${turnId}/${fileId}`;
    const bytes = Buffer.from(data, "base64");
    const before = this.waiting.get(key);
    // Sent twice, or more than any turn may have: none of it is kept.
    if (before?.parts.has(part) || (before?.bytes ?? 0) + bytes.length > MAX_TURN_FILES_BYTES) {
      this.drop(key);
      return;
    }
    if (before) clearTimeout(before.timer);
    const file = before ?? { parts: new Map(), bytes: 0 };
    file.parts.set(part, bytes);
    file.bytes += bytes.length;
    this.held += bytes.length;
    const timer = setTimeout(() => this.drop(key), KEEP_MS);
    timer.unref?.();
    // Last again: the oldest go first.
    this.waiting.delete(key);
    this.waiting.set(key, { ...file, timer });
    for (const oldest of this.waiting.keys()) {
      if (this.held <= MAX_WAITING) break;
      this.drop(oldest);
    }
  }

  /** The documents a turn names, given up here; which one did not come, when one did not. */
  take(
    turnId: string,
    refs: TurnFileRef[],
  ): { text: string; blocks: PdfBlock[] } | { missing: string } {
    const found = refs.map((ref) => this.whole(`${turnId}/${ref.fileId}`, ref));
    this.forget(turnId);
    const text: string[] = [];
    const blocks: PdfBlock[] = [];
    for (const [i, ref] of refs.entries()) {
      const bytes = found[i];
      const name = flatten(ref.name);
      if (ref.mediaType === "application/pdf") {
        if (bytes?.toString("latin1", 0, 5) !== "%PDF-") return { missing: ref.fileId };
        text.push(markData(`The person attached the PDF ${name} to this message.`, "devpit:file"));
        const data = bytes.toString("base64");
        const source = { type: "base64" as const, media_type: ref.mediaType, data };
        blocks.push({ type: "document", title: name, source });
      } else {
        const said = bytes && textOf(bytes);
        if (said === undefined) return { missing: ref.fileId };
        text.push(markData(`The person attached the file ${name}:\n\n${said}`, "devpit:file"));
      }
    }
    return { text: text.join("\n\n"), blocks };
  }

  /** Gives up what waits for a turn. */
  forget(turnId: string): void {
    for (const key of [...this.waiting.keys()]) if (key.startsWith(`${turnId}/`)) this.drop(key);
  }

  clear(): void {
    for (const key of [...this.waiting.keys()]) this.drop(key);
  }

  private whole(key: string, ref: TurnFileRef): Buffer | undefined {
    const file = this.waiting.get(key);
    if (!file || file.bytes !== ref.bytes || file.parts.size !== ref.parts) return undefined;
    const parts = Array.from({ length: ref.parts }, (_, i) => file.parts.get(i));
    return parts.every((part) => part !== undefined) ? Buffer.concat(parts) : undefined;
  }

  private drop(key: string): void {
    const file = this.waiting.get(key);
    if (!file) return;
    clearTimeout(file.timer);
    this.held -= file.bytes;
    this.waiting.delete(key);
  }
}
