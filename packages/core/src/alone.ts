import { Database } from "bun:sqlite";
import { basename, dirname, join } from "node:path";
import { privateDir } from "./files.ts";

/** How long one waits for another to be done: what it guards takes milliseconds. */
const ALONE_MS = 20_000;

/**
 * Runs a read, a decision and a write of one of the node's files while no
 * other process of the node does, so that neither undoes the other's. The
 * lock is SQLite's on an empty file: the system lets go of it when its
 * process ends, however it does, so none is ever left to be taken over.
 */
export async function alone<T>(path: string, work: () => Promise<T>): Promise<T> {
  const lock = new Database(join(await privateDir(dirname(path)), `${basename(path)}.lock`));
  try {
    for (const deadline = Date.now() + ALONE_MS; ; ) {
      try {
        lock.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (!(error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw error;
        if (Date.now() > deadline) throw new Error(`${path} is being changed by another process.`);
      }
      await Bun.sleep(10 + Math.random() * 20);
    }
    return await work();
  } finally {
    lock.close();
  }
}
