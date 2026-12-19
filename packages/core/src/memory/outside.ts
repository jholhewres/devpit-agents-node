import { z } from "zod";
import { readJson, writePrivateFile } from "../files.ts";

/** The most conversations marked; with more, what is not among them is not known. */
const KEPT = 4096;
const stored = z.array(z.string());

/**
 * The CLI conversations known to have read from outside (0600, local): their
 * files may lag behind, or be gone.
 */
export class OutsideMarks {
  private marked: Promise<Set<string>> | undefined;
  /** The last write failed: the next call writes, with or without another to mark. */
  private unwritten = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  /** Whether `id` is marked; undefined when that cannot be told. */
  async of(id: string): Promise<boolean | undefined> {
    const marked = await this.read().catch(() => undefined);
    if (!marked) return undefined;
    return marked.has(id) || (marked.size >= KEPT ? undefined : false);
  }

  /** Marks them for good; written down when this settles. */
  mark(ids: string[]): Promise<void> {
    const run = this.writing.then(async () => {
      // One that cannot be read is left as it is: begun again, it would clear those it marked.
      const marked = await this.read();
      const fresh = ids.filter((id) => !marked.has(id));
      if (!fresh.length && !this.unwritten) return;
      for (const id of fresh) marked.add(id);
      for (const id of marked) {
        if (marked.size <= KEPT) break;
        marked.delete(id);
      }
      this.unwritten = true;
      await writePrivateFile(this.path, `${JSON.stringify([...marked])}\n`);
      this.unwritten = false;
    });
    this.writing = run.catch(() => {});
    return run;
  }

  private read(): Promise<Set<string>> {
    this.marked ??= readJson(this.path).then((data) => new Set(stored.parse(data ?? [])));
    return this.marked;
  }
}
