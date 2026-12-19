/** More than this between two looks is the computer asleep, not a wait. */
const GAP_MS = 20_000;

/** How long it has waited, asked at every step; what the computer slept in between does not count. */
export function awake(now: () => number = Date.now): () => number {
  let last = now();
  let waited = 0;
  return () => {
    const at = now();
    waited += Math.min(Math.max(0, at - last), GAP_MS);
    last = at;
    return waited;
  };
}
