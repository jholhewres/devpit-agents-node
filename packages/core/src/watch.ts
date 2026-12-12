import { type FSWatcher, watch } from "node:fs";

/** Changes this close together are told once. */
const JOIN_MS = 50;

/**
 * Calls back when a file, or one directly in a folder, changes: at once, then at
 * most every `joinMs` while changes go on. The system may lose an event or have
 * none to give, so whoever asks also looks by itself now and then. Returns how
 * to stop.
 */
export function watchChanges(
  path: string,
  changed: () => void,
  options: { joinMs?: number; only?: (file: string) => boolean } = {},
): () => void {
  let pause: ReturnType<typeof setTimeout> | undefined;
  let again = false;
  const tell = () => {
    pause = setTimeout(() => {
      pause = undefined;
      if (!again) return;
      again = false;
      tell();
    }, options.joinMs ?? JOIN_MS);
    changed();
  };
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(path, (_event, file) => {
      if (file && options.only && !options.only(String(file))) return;
      if (pause) again = true;
      else tell();
    });
    // As when there is none: the caller's own look finds what changed.
    watcher.on("error", () => watcher?.close());
  } catch {}
  return () => {
    clearTimeout(pause);
    again = false;
    watcher?.close();
  };
}
