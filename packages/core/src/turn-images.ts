import { MAX_TURN_IMAGES, type TurnImage } from "@devpit/protocol";
import type { PdfBlock } from "./turn-files.ts";

/** How long a picture waits for the turn that names it. */
const KEEP_MS = 60_000;
/** The most pictures waiting at once, of all turns. */
const MAX_WAITING = MAX_TURN_IMAGES * 8;

type Ref = { imageId: string; mediaType: string; bytes: number };
/** A picture as the CLI takes it in its input. */
export type ImageBlock = {
  type: "image";
  source: { type: "base64"; media_type: string; data: string };
};

/** What goes to a CLI beside a message's text. */
export type InputBlock = ImageBlock | PdfBlock;

const ascii = (bytes: Uint8Array, from: number, to: number) =>
  String.fromCharCode(...bytes.subarray(from, to));
/** Whether the bytes begin as their type says. */
const IS: Record<string, (b: Uint8Array) => boolean> = {
  "image/png": (b) => ascii(b, 0, 8) === "\x89PNG\r\n\x1a\n",
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/gif": (b) => ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a",
  "image/webp": (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP",
};

/**
 * The pictures of turns that have not started yet, in memory only and for a
 * minute at most. One that is not the picture it says is never kept.
 */
export class TurnImages {
  private readonly waiting = new Map<
    string,
    { image: TurnImage; bytes: number; timer: ReturnType<typeof setTimeout> }
  >();

  /** Keeps a picture for its turn; false when it is not one. */
  keep(image: TurnImage): boolean {
    const bytes = Buffer.from(image.data, "base64");
    if (!bytes.length || !IS[image.mediaType]?.(bytes)) return false;
    const key = `${image.turnId}/${image.imageId}`;
    this.drop(key);
    if (this.waiting.size >= MAX_WAITING) this.drop(this.waiting.keys().next().value as string);
    const timer = setTimeout(() => this.waiting.delete(key), KEEP_MS);
    timer.unref?.();
    this.waiting.set(key, { image, bytes: bytes.length, timer });
    return true;
  }

  /** The pictures a turn names, given up here; which one did not come, when one did not. */
  take(turnId: string, refs: Ref[]): { blocks: ImageBlock[] } | { missing: string } {
    const found = refs.map((ref) => {
      const held = this.waiting.get(`${turnId}/${ref.imageId}`);
      return held && held.image.mediaType === ref.mediaType && held.bytes === ref.bytes
        ? held.image
        : undefined;
    });
    for (const key of [...this.waiting.keys()]) if (key.startsWith(`${turnId}/`)) this.drop(key);
    const gone = refs.find((_, i) => !found[i]);
    if (gone) return { missing: gone.imageId };
    return {
      blocks: (found as TurnImage[]).map((image) => ({
        type: "image",
        source: { type: "base64", media_type: image.mediaType, data: image.data },
      })),
    };
  }

  clear(): void {
    for (const key of [...this.waiting.keys()]) this.drop(key);
  }

  private drop(key: string): void {
    const held = this.waiting.get(key);
    if (!held) return;
    clearTimeout(held.timer);
    this.waiting.delete(key);
  }
}
